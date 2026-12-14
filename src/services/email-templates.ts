import { EmailMessage } from './email.service';

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function wrapEmailLayout(params: {
  appName: string;
  companyName: string;
  title: string;
  bodyHtml: string;
}): string {
  const appName = escapeHtml(params.appName);
  const companyName = escapeHtml(params.companyName);
  const title = escapeHtml(params.title);

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${title}</title>
</head>
<body style="margin:0;padding:0;background-color:#f4f6f8;font-family:Arial,Helvetica,sans-serif;color:#1f2937;">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="padding:24px 12px;">
    <tr>
      <td align="center">
        <table role="presentation" width="600" cellspacing="0" cellpadding="0" style="max-width:600px;width:100%;background:#ffffff;border-radius:8px;overflow:hidden;border:1px solid #e5e7eb;">
          <tr>
            <td style="background:#0f766e;color:#ffffff;padding:20px 24px;">
              <div style="font-size:12px;letter-spacing:0.08em;text-transform:uppercase;opacity:0.9;">${appName}</div>
              <h1 style="margin:6px 0 0;font-size:20px;font-weight:600;">${title}</h1>
            </td>
          </tr>
          <tr>
            <td style="padding:24px;line-height:1.6;font-size:14px;">
              ${params.bodyHtml}
            </td>
          </tr>
          <tr>
            <td style="background:#f9fafb;color:#6b7280;padding:16px 24px;font-size:12px;border-top:1px solid #e5e7eb;">
              This is an automated security notification from <strong>${companyName}</strong> (${appName}). Please do not reply to this email.
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

export function buildAdminWelcomeEmail(params: {
  appName: string;
  companyName: string;
  adminName: string;
  email: string;
  temporaryPassword: string;
  loginUrl?: string;
}): EmailMessage {
  const safeName = escapeHtml(params.adminName);
  const safeCompany = escapeHtml(params.companyName);
  const safeEmail = escapeHtml(params.email);
  const safePassword = escapeHtml(params.temporaryPassword);
  const safeUrl = params.loginUrl ? escapeHtml(params.loginUrl) : null;

  const subject = `[${params.appName}] Your Admin Account Credentials`;

  const bodyHtml = `
    <p>Hello <strong>${safeName}</strong>,</p>
    <p>A Super Admin at <strong>${safeCompany}</strong> has created an <strong>Admin</strong> account for you on ${escapeHtml(params.appName)}.</p>
    <table role="presentation" width="100%" cellspacing="0" cellpadding="8" style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;margin:16px 0;">
      <tr>
        <td style="width:160px;color:#475569;font-weight:600;">Login Email</td>
        <td style="font-family:monospace;">${safeEmail}</td>
      </tr>
      <tr>
        <td style="color:#475569;font-weight:600;">Temporary Password</td>
        <td style="font-family:monospace;">${safePassword}</td>
      </tr>
      ${safeUrl ? `<tr><td style="color:#475569;font-weight:600;">Portal URL</td><td><a href="${safeUrl}">${safeUrl}</a></td></tr>` : ''}
    </table>
    <p style="background:#fffbeb;border-left:4px solid #f59e0b;padding:10px 12px;margin:16px 0;">
      <strong>Important Security Notice:</strong> On your first login, you will be required to change this temporary password and set up two-factor authentication (MFA) before accessing the dashboard.
    </p>
  `;

  const text = [
    `Hello ${params.adminName},`,
    '',
    `A Super Admin at ${params.companyName} has created an Admin account for you on ${params.appName}.`,
    '',
    `Login Email: ${params.email}`,
    `Temporary Password: ${params.temporaryPassword}`,
    ...(params.loginUrl ? [`Portal URL: ${params.loginUrl}`] : []),
    '',
    'Security Notice: On your first login, you are required to change your password and complete MFA setup before accessing the dashboard.',
  ].join('\n');

  return {
    to: params.email,
    subject,
    html: wrapEmailLayout({
      appName: params.appName,
      companyName: params.companyName,
      title: 'Admin Account Created',
      bodyHtml,
    }),
    text,
  };
}

export function buildEmployeeWelcomeEmail(params: {
  appName: string;
  companyName: string;
  employeeName: string;
  employeeCode: string;
  departmentName: string;
  designation: string;
  email: string;
  temporaryPassword: string;
  loginUrl?: string;
}): EmailMessage {
  const safeName = escapeHtml(params.employeeName);
  const safeCompany = escapeHtml(params.companyName);
  const safeCode = escapeHtml(params.employeeCode);
  const safeDept = escapeHtml(params.departmentName);
  const safeDesignation = escapeHtml(params.designation);
  const safeEmail = escapeHtml(params.email);
  const safePassword = escapeHtml(params.temporaryPassword);
  const safeUrl = params.loginUrl ? escapeHtml(params.loginUrl) : null;

  const subject = `[${params.appName}] Welcome to ${params.companyName} - Account Credentials (${params.employeeCode})`;

  const bodyHtml = `
    <p>Hello <strong>${safeName}</strong>,</p>
    <p>Welcome to <strong>${safeCompany}</strong>! Your employee profile and ERP account have been created.</p>
    <table role="presentation" width="100%" cellspacing="0" cellpadding="8" style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;margin:16px 0;">
      <tr>
        <td style="width:160px;color:#475569;font-weight:600;">Employee ID</td>
        <td style="font-family:monospace;font-weight:600;">${safeCode}</td>
      </tr>
      <tr>
        <td style="color:#475569;font-weight:600;">Department</td>
        <td>${safeDept}</td>
      </tr>
      <tr>
        <td style="color:#475569;font-weight:600;">Position / Designation</td>
        <td>${safeDesignation}</td>
      </tr>
      <tr>
        <td style="color:#475569;font-weight:600;">Login Email</td>
        <td style="font-family:monospace;">${safeEmail}</td>
      </tr>
      <tr>
        <td style="color:#475569;font-weight:600;">Temporary Password</td>
        <td style="font-family:monospace;">${safePassword}</td>
      </tr>
      ${safeUrl ? `<tr><td style="color:#475569;font-weight:600;">Portal URL</td><td><a href="${safeUrl}">${safeUrl}</a></td></tr>` : ''}
    </table>
    <p style="background:#fffbeb;border-left:4px solid #f59e0b;padding:10px 12px;margin:16px 0;">
      <strong>Important Security Notice:</strong> On your first login, you must change your temporary password and set up two-factor authentication (MFA) before accessing the system.
    </p>
  `;

  const text = [
    `Hello ${params.employeeName},`,
    '',
    `Welcome to ${params.companyName}! Your employee ERP account has been created.`,
    '',
    `Employee ID: ${params.employeeCode}`,
    `Department: ${params.departmentName}`,
    `Position / Designation: ${params.designation}`,
    `Login Email: ${params.email}`,
    `Temporary Password: ${params.temporaryPassword}`,
    ...(params.loginUrl ? [`Portal URL: ${params.loginUrl}`] : []),
    '',
    'Security Notice: On your first login, you must change your temporary password and complete MFA setup before accessing the system.',
  ].join('\n');

  return {
    to: params.email,
    subject,
    html: wrapEmailLayout({
      appName: params.appName,
      companyName: params.companyName,
      title: 'Welcome - Employee Account Created',
      bodyHtml,
    }),
    text,
  };
}

export function buildPasswordResetEmail(params: {
  appName: string;
  companyName: string;
  recipientName: string;
  roleLabel: string;
  employeeCode?: string;
  email: string;
  temporaryPassword: string;
  loginUrl?: string;
}): EmailMessage {
  const safeName = escapeHtml(params.recipientName);
  const safeRole = escapeHtml(params.roleLabel);
  const safeEmail = escapeHtml(params.email);
  const safePassword = escapeHtml(params.temporaryPassword);
  const safeUrl = params.loginUrl ? escapeHtml(params.loginUrl) : null;

  const subject = `[${params.appName}] Password Reset Notification`;

  const bodyHtml = `
    <p>Hello <strong>${safeName}</strong>,</p>
    <p>Your ${safeRole} account password has been reset by an authorized administrator.</p>
    <table role="presentation" width="100%" cellspacing="0" cellpadding="8" style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:6px;margin:16px 0;">
      ${params.employeeCode ? `<tr><td style="width:160px;color:#475569;font-weight:600;">Employee ID</td><td style="font-family:monospace;">${escapeHtml(params.employeeCode)}</td></tr>` : ''}
      <tr>
        <td style="width:160px;color:#475569;font-weight:600;">Login Email</td>
        <td style="font-family:monospace;">${safeEmail}</td>
      </tr>
      <tr>
        <td style="color:#475569;font-weight:600;">New Temporary Password</td>
        <td style="font-family:monospace;">${safePassword}</td>
      </tr>
      ${safeUrl ? `<tr><td style="color:#475569;font-weight:600;">Portal URL</td><td><a href="${safeUrl}">${safeUrl}</a></td></tr>` : ''}
    </table>
    <p style="background:#fffbeb;border-left:4px solid #f59e0b;padding:10px 12px;margin:16px 0;">
      <strong>Action Required:</strong> You will be required to change this temporary password on your next login.
    </p>
  `;

  const text = [
    `Hello ${params.recipientName},`,
    '',
    `Your ${params.roleLabel} account password has been reset by an authorized administrator.`,
    ...(params.employeeCode ? [`Employee ID: ${params.employeeCode}`] : []),
    `Login Email: ${params.email}`,
    `New Temporary Password: ${params.temporaryPassword}`,
    ...(params.loginUrl ? [`Portal URL: ${params.loginUrl}`] : []),
    '',
    'Action Required: You will be required to change this temporary password on your next login.',
  ].join('\n');

  return {
    to: params.email,
    subject,
    html: wrapEmailLayout({
      appName: params.appName,
      companyName: params.companyName,
      title: 'Password Reset',
      bodyHtml,
    }),
    text,
  };
}
