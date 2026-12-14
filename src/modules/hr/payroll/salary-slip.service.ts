import PDFDocument from 'pdfkit';
import { formatCalendarDate } from '../hr.utils';

const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

export interface SalarySlipRenderData {
  company: {
    name: string;
    address: string;
    gstNumber: string;
    contactNumber: string;
    email: string;
  };
  employee: {
    employeeCode: string;
    name: string;
    email: string;
    designation: string;
    departmentName: string;
    joiningDate: Date;
  };
  payroll: {
    id: string;
    year: number;
    month: number;
    status: string;
    currency: string;
    basicSalary: number;
    hra: number;
    allowances: number;
    incentives: number;
    grossSalary: number;
    daysInMonth: number;
    presentDays: number;
    halfDays: number;
    paidLeaveDays: number;
    unpaidLeaveDays: number;
    absentDays: number;
    lateDays: number;
    payableDays: number;
    attendanceDeduction: number;
    configuredDeductions: number;
    otherDeductions: number;
    totalDeductions: number;
    netSalary: number;
    earningBreakdown: Array<{ name: string; amount: number }>;
    deductionBreakdown: Array<{ name: string; amount: number; code?: string }>;
    paymentReference: string | null;
    paidAt: Date | null;
    remarks: string | null;
  };
}

function formatMoney(currency: string, amount: number): string {
  return `${currency} ${amount.toFixed(2)}`;
}

export async function generateSalarySlipPdfBuffer(data: SalarySlipRenderData): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      margin: 42,
      info: {
        Title: `Salary Slip - ${data.employee.employeeCode} (${data.payroll.month}/${data.payroll.year})`,
        Author: data.company.name,
        Subject: 'Monthly Employee Salary Slip',
      },
    });

    const chunks: Buffer[] = [];
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', (err: Error) => reject(err));

    const monthLabel = MONTH_NAMES[data.payroll.month - 1] ?? String(data.payroll.month);
    const pageWidth = doc.page.width - doc.page.margins.left - doc.page.margins.right;
    const leftX = doc.page.margins.left;

    // Header Banner
    doc
      .rect(leftX, 40, pageWidth, 68)
      .fill('#0f766e');

    doc
      .fillColor('#ffffff')
      .font('Helvetica-Bold')
      .fontSize(16)
      .text(data.company.name, leftX + 16, 52, { width: pageWidth - 32 });

    doc
      .font('Helvetica')
      .fontSize(9)
      .fillColor('#ccfbf1')
      .text(
        `${data.company.address} | GSTIN: ${data.company.gstNumber} | Ph: ${data.company.contactNumber}`,
        leftX + 16,
        74,
        { width: pageWidth - 32 },
      );

    // Title Row
    let y = 124;
    doc
      .fillColor('#0f172a')
      .font('Helvetica-Bold')
      .fontSize(13)
      .text(`SALARY SLIP — ${monthLabel.toUpperCase()} ${data.payroll.year}`, leftX, y);

    doc
      .font('Helvetica-Bold')
      .fontSize(9)
      .fillColor('#0f766e')
      .text(`STATUS: ${data.payroll.status}`, leftX, y + 3, {
        width: pageWidth,
        align: 'right',
      });

    y += 26;
    doc
      .moveTo(leftX, y)
      .lineTo(leftX + pageWidth, y)
      .strokeColor('#cbd5e1')
      .lineWidth(1)
      .stroke();

    // Employee Details Box
    y += 12;
    doc.rect(leftX, y, pageWidth, 84).fillAndStroke('#f8fafc', '#e2e8f0');

    const col1X = leftX + 12;
    const col2X = leftX + pageWidth / 2 + 12;
    doc.fillColor('#334155').font('Helvetica').fontSize(9);

    doc.font('Helvetica-Bold').text('Employee Name:', col1X, y + 12);
    doc.font('Helvetica').text(data.employee.name, col1X + 95, y + 12);

    doc.font('Helvetica-Bold').text('Employee ID:', col1X, y + 30);
    doc.font('Helvetica').text(data.employee.employeeCode, col1X + 95, y + 30);

    doc.font('Helvetica-Bold').text('Department:', col1X, y + 48);
    doc.font('Helvetica').text(data.employee.departmentName, col1X + 95, y + 48);

    doc.font('Helvetica-Bold').text('Designation:', col2X, y + 12);
    doc.font('Helvetica').text(data.employee.designation, col2X + 85, y + 12);

    doc.font('Helvetica-Bold').text('Joining Date:', col2X, y + 30);
    doc.font('Helvetica').text(formatCalendarDate(data.employee.joiningDate), col2X + 85, y + 30);

    doc.font('Helvetica-Bold').text('Payable Days:', col2X, y + 48);
    doc
      .font('Helvetica')
      .text(`${data.payroll.payableDays} / ${data.payroll.daysInMonth}`, col2X + 85, y + 48);

    doc.font('Helvetica-Bold').text('Email:', col1X, y + 66);
    doc.font('Helvetica').text(data.employee.email, col1X + 95, y + 66);

    if (data.payroll.paymentReference) {
      doc.font('Helvetica-Bold').text('Payment Ref:', col2X, y + 66);
      doc.font('Helvetica').text(data.payroll.paymentReference, col2X + 85, y + 66);
    }

    // Attendance Summary Strip
    y += 98;
    doc.rect(leftX, y, pageWidth, 34).fillAndStroke('#f0fdfa', '#99f6e4');
    doc
      .fillColor('#115e59')
      .font('Helvetica-Bold')
      .fontSize(8.5)
      .text(
        `Attendance Summary — Present: ${data.payroll.presentDays}  |  Half-Day: ${data.payroll.halfDays}  |  Paid Leave: ${data.payroll.paidLeaveDays}  |  Unpaid Leave: ${data.payroll.unpaidLeaveDays}  |  Absent: ${data.payroll.absentDays}  |  Late: ${data.payroll.lateDays}`,
        leftX + 12,
        y + 12,
        { width: pageWidth - 24 },
      );

    // Earnings & Deductions Tables
    y += 50;
    const halfWidth = (pageWidth - 16) / 2;
    const earnX = leftX;
    const dedX = leftX + halfWidth + 16;

    // Table Headers
    doc.rect(earnX, y, halfWidth, 24).fill('#0f172a');
    doc.rect(dedX, y, halfWidth, 24).fill('#0f172a');

    doc
      .fillColor('#ffffff')
      .font('Helvetica-Bold')
      .fontSize(9.5)
      .text('EARNINGS', earnX + 10, y + 7)
      .text('AMOUNT', earnX + halfWidth - 82, y + 7, { width: 72, align: 'right' });

    doc
      .text('DEDUCTIONS', dedX + 10, y + 7)
      .text('AMOUNT', dedX + halfWidth - 82, y + 7, { width: 72, align: 'right' });

    const earningsRows: Array<{ label: string; amount: number }> = [
      { label: 'Basic Salary', amount: data.payroll.basicSalary },
      { label: 'House Rent Allowance (HRA)', amount: data.payroll.hra },
      ...(data.payroll.earningBreakdown.length > 0
        ? data.payroll.earningBreakdown.map((item) => ({
            label: item.name,
            amount: item.amount,
          }))
        : data.payroll.allowances > 0
          ? [{ label: 'Allowances', amount: data.payroll.allowances }]
          : []),
      ...(data.payroll.incentives > 0
        ? [{ label: 'Incentives / Bonus', amount: data.payroll.incentives }]
        : []),
    ];

    const deductionRows: Array<{ label: string; amount: number }> = [];
    if (data.payroll.attendanceDeduction > 0) {
      deductionRows.push({
        label: 'Unpaid Leave / Absence Deduction',
        amount: data.payroll.attendanceDeduction,
      });
    }
    for (const item of data.payroll.deductionBreakdown) {
      if (item.amount > 0) {
        deductionRows.push({ label: item.name, amount: item.amount });
      }
    }
    if (data.payroll.otherDeductions > 0) {
      deductionRows.push({ label: 'Other Deductions', amount: data.payroll.otherDeductions });
    }
    if (deductionRows.length === 0) {
      deductionRows.push({ label: 'No Deductions', amount: 0 });
    }

    const rowHeight = 22;
    const maxRows = Math.max(earningsRows.length, deductionRows.length);

    let rowY = y + 24;
    for (let i = 0; i < maxRows; i++) {
      const bg = i % 2 === 0 ? '#ffffff' : '#f8fafc';
      doc.rect(earnX, rowY, halfWidth, rowHeight).fillAndStroke(bg, '#e2e8f0');
      doc.rect(dedX, rowY, halfWidth, rowHeight).fillAndStroke(bg, '#e2e8f0');

      const earn = earningsRows[i];
      if (earn) {
        doc
          .fillColor('#0f172a')
          .font('Helvetica')
          .fontSize(9)
          .text(earn.label, earnX + 10, rowY + 6, { width: halfWidth - 95 })
          .text(formatMoney(data.payroll.currency, earn.amount), earnX + halfWidth - 82, rowY + 6, {
            width: 72,
            align: 'right',
          });
      }

      const ded = deductionRows[i];
      if (ded) {
        doc
          .fillColor('#0f172a')
          .font('Helvetica')
          .fontSize(9)
          .text(ded.label, dedX + 10, rowY + 6, { width: halfWidth - 95 })
          .text(formatMoney(data.payroll.currency, ded.amount), dedX + halfWidth - 82, rowY + 6, {
            width: 72,
            align: 'right',
          });
      }

      rowY += rowHeight;
    }

    // Totals Row
    doc.rect(earnX, rowY, halfWidth, 26).fillAndStroke('#e2e8f0', '#cbd5e1');
    doc.rect(dedX, rowY, halfWidth, 26).fillAndStroke('#e2e8f0', '#cbd5e1');

    doc
      .fillColor('#0f172a')
      .font('Helvetica-Bold')
      .fontSize(9.5)
      .text('Gross Salary', earnX + 10, rowY + 8)
      .text(
        formatMoney(data.payroll.currency, data.payroll.grossSalary),
        earnX + halfWidth - 82,
        rowY + 8,
        { width: 72, align: 'right' },
      );

    doc
      .text('Total Deductions', dedX + 10, rowY + 8)
      .text(
        formatMoney(data.payroll.currency, data.payroll.totalDeductions),
        dedX + halfWidth - 82,
        rowY + 8,
        { width: 72, align: 'right' },
      );

    // Net Salary Summary Banner
    const netY = rowY + 42;
    doc.rect(leftX, netY, pageWidth, 48).fillAndStroke('#0f766e', '#0f766e');
    doc
      .fillColor('#ccfbf1')
      .font('Helvetica-Bold')
      .fontSize(10)
      .text('NET PAYABLE SALARY', leftX + 16, netY + 10);
    doc
      .fillColor('#ffffff')
      .font('Helvetica-Bold')
      .fontSize(16)
      .text(
        formatMoney(data.payroll.currency, data.payroll.netSalary),
        leftX + 16,
        netY + 16,
        { width: pageWidth - 32, align: 'right' },
      );

    if (data.payroll.remarks) {
      doc
        .fillColor('#475569')
        .font('Helvetica')
        .fontSize(8.5)
        .text(`Remarks: ${data.payroll.remarks}`, leftX, netY + 60, { width: pageWidth });
    }

    // Footer
    doc
      .fillColor('#64748b')
      .font('Helvetica')
      .fontSize(8)
      .text(
        `This is a confidential system-generated salary slip for ${data.employee.name} (${data.employee.employeeCode}). Generated on ${new Date().toISOString().slice(0, 10)}.`,
        leftX,
        doc.page.height - 64,
        { width: pageWidth, align: 'center' },
      );

    doc.end();
  });
}
