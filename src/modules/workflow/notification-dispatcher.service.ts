import {
  NotificationChannel,
  NotificationDeliveryStatus,
  PrismaClient,
} from '@prisma/client';
import { getEnv } from '../../config/env';
import { AuthContext } from '../../middleware/auth.middleware';
import { EmailSender } from '../../services/email.service';
import { SmsSender } from '../../services/sms.service';
import { NotFoundError } from '../../utils/errors';

export interface NotificationTarget {
  userId?: string | null;
  employeeId?: string | null;
  name?: string | null;
  email?: string | null;
  mobileNumber?: string | null;
}

export interface DispatchNotificationInput {
  companyId: string;
  companyName?: string;
  targets: NotificationTarget[];
  channel: NotificationChannel;
  eventType: string;
  referenceModule: string;
  referenceId: string;
  subject: string;
  bodyText: string;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildHtmlEmail(appName: string, companyName: string, subject: string, bodyText: string): string {
  const safeBody = bodyText
    .split('\n')
    .map((line) => `<p style="margin:0 0 8px;">${escapeHtml(line)}</p>`)
    .join('');

  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8" /><title>${escapeHtml(subject)}</title></head>
<body style="margin:0;padding:24px;background:#f4f6f8;font-family:Arial,Helvetica,sans-serif;color:#1f2937;">
  <table role="presentation" width="600" cellspacing="0" cellpadding="0" style="margin:0 auto;max-width:600px;width:100%;background:#ffffff;border:1px solid #e5e7eb;border-radius:8px;overflow:hidden;">
    <tr>
      <td style="background:#0f766e;color:#ffffff;padding:18px 24px;">
        <div style="font-size:12px;opacity:0.9;text-transform:uppercase;">${escapeHtml(appName)}</div>
        <h2 style="margin:4px 0 0;font-size:18px;">${escapeHtml(subject)}</h2>
      </td>
    </tr>
    <tr><td style="padding:24px;font-size:14px;line-height:1.6;">${safeBody}</td></tr>
    <tr><td style="padding:14px 24px;background:#f9fafb;color:#6b7280;font-size:12px;border-top:1px solid #e5e7eb;">${escapeHtml(companyName)} &mdash; Notification</td></tr>
  </table>
</body>
</html>`;
}

export async function dispatchNotification(
  prisma: PrismaClient,
  deps: { emailSender?: EmailSender; smsSender?: SmsSender },
  input: DispatchNotificationInput,
): Promise<{
  sentCount: number;
  failedCount: number;
  logs: Array<{ id: string; channel: NotificationChannel; status: NotificationDeliveryStatus }>;
}> {
  const env = getEnv();
  const company =
    input.companyName ??
    (
      await prisma.company.findUnique({
        where: { id: input.companyId },
        select: { name: true },
      })
    )?.name ??
    env.APP_NAME;

  const uniqueTargets = new Map<string, NotificationTarget>();
  for (const t of input.targets) {
    const key = t.userId ?? t.employeeId ?? t.email ?? t.mobileNumber ?? '';
    if (key) {
      uniqueTargets.set(key, t);
    }
  }

  let sentCount = 0;
  let failedCount = 0;
  const createdLogs: Array<{ id: string; channel: NotificationChannel; status: NotificationDeliveryStatus }> = [];

  const channelsToRun: NotificationChannel[] =
    input.channel === NotificationChannel.EMAIL_AND_SMS
      ? [NotificationChannel.IN_APP, NotificationChannel.EMAIL, NotificationChannel.SMS]
      : [input.channel];

  for (const target of uniqueTargets.values()) {
    for (const ch of channelsToRun) {
      if (ch === NotificationChannel.IN_APP) {
        const log = await prisma.notificationLog.create({
          data: {
            companyId: input.companyId,
            recipientUserId: target.userId ?? null,
            recipientEmployeeId: target.employeeId ?? null,
            recipientEmail: target.email ?? null,
            recipientMobile: target.mobileNumber ?? null,
            channel: NotificationChannel.IN_APP,
            eventType: input.eventType,
            referenceModule: input.referenceModule,
            referenceId: input.referenceId,
            subject: input.subject,
            body: input.bodyText,
            status: NotificationDeliveryStatus.SENT,
            providerResponse: 'IN_APP_RECORDED',
            sentAt: new Date(),
          },
          select: { id: true, channel: true, status: true },
        });
        sentCount += 1;
        createdLogs.push(log);
        continue;
      }

      if (ch === NotificationChannel.EMAIL) {
        if (!target.email || !deps.emailSender) {
          const log = await prisma.notificationLog.create({
            data: {
              companyId: input.companyId,
              recipientUserId: target.userId ?? null,
              recipientEmployeeId: target.employeeId ?? null,
              recipientEmail: target.email ?? null,
              channel: NotificationChannel.EMAIL,
              eventType: input.eventType,
              referenceModule: input.referenceModule,
              referenceId: input.referenceId,
              subject: input.subject,
              body: input.bodyText,
              status: target.email ? NotificationDeliveryStatus.FAILED : NotificationDeliveryStatus.SKIPPED,
              errorMessage: !target.email
                ? 'Recipient email not configured'
                : 'Email sender provider unavailable',
            },
            select: { id: true, channel: true, status: true },
          });
          if (log.status === NotificationDeliveryStatus.FAILED) failedCount += 1;
          createdLogs.push(log);
          continue;
        }

        try {
          await deps.emailSender.sendEmail({
            to: target.email,
            subject: input.subject,
            text: input.bodyText,
            html: buildHtmlEmail(env.APP_NAME, company, input.subject, input.bodyText),
          });
          const log = await prisma.notificationLog.create({
            data: {
              companyId: input.companyId,
              recipientUserId: target.userId ?? null,
              recipientEmployeeId: target.employeeId ?? null,
              recipientEmail: target.email,
              channel: NotificationChannel.EMAIL,
              eventType: input.eventType,
              referenceModule: input.referenceModule,
              referenceId: input.referenceId,
              subject: input.subject,
              body: input.bodyText,
              status: NotificationDeliveryStatus.SENT,
              providerResponse: 'PROVIDER_CONFIRMED',
              sentAt: new Date(),
            },
            select: { id: true, channel: true, status: true },
          });
          sentCount += 1;
          createdLogs.push(log);
        } catch (err) {
          const log = await prisma.notificationLog.create({
            data: {
              companyId: input.companyId,
              recipientUserId: target.userId ?? null,
              recipientEmployeeId: target.employeeId ?? null,
              recipientEmail: target.email,
              channel: NotificationChannel.EMAIL,
              eventType: input.eventType,
              referenceModule: input.referenceModule,
              referenceId: input.referenceId,
              subject: input.subject,
              body: input.bodyText,
              status: NotificationDeliveryStatus.FAILED,
              errorMessage: err instanceof Error ? err.message : 'Email delivery error',
            },
            select: { id: true, channel: true, status: true },
          });
          failedCount += 1;
          createdLogs.push(log);
        }
        continue;
      }

      if (ch === NotificationChannel.SMS) {
        if (!target.mobileNumber || !deps.smsSender) {
          const log = await prisma.notificationLog.create({
            data: {
              companyId: input.companyId,
              recipientUserId: target.userId ?? null,
              recipientEmployeeId: target.employeeId ?? null,
              recipientMobile: target.mobileNumber ?? null,
              channel: NotificationChannel.SMS,
              eventType: input.eventType,
              referenceModule: input.referenceModule,
              referenceId: input.referenceId,
              subject: input.subject,
              body: input.bodyText,
              status: target.mobileNumber
                ? NotificationDeliveryStatus.FAILED
                : NotificationDeliveryStatus.SKIPPED,
              errorMessage: !target.mobileNumber
                ? 'Recipient mobile number not configured'
                : 'SMS sender provider unavailable',
            },
            select: { id: true, channel: true, status: true },
          });
          if (log.status === NotificationDeliveryStatus.FAILED) failedCount += 1;
          createdLogs.push(log);
          continue;
        }

        try {
          await deps.smsSender.sendSms(target.mobileNumber, input.bodyText);
          const log = await prisma.notificationLog.create({
            data: {
              companyId: input.companyId,
              recipientUserId: target.userId ?? null,
              recipientEmployeeId: target.employeeId ?? null,
              recipientMobile: target.mobileNumber,
              channel: NotificationChannel.SMS,
              eventType: input.eventType,
              referenceModule: input.referenceModule,
              referenceId: input.referenceId,
              subject: input.subject,
              body: input.bodyText,
              status: NotificationDeliveryStatus.SENT,
              providerResponse: 'PROVIDER_CONFIRMED',
              sentAt: new Date(),
            },
            select: { id: true, channel: true, status: true },
          });
          sentCount += 1;
          createdLogs.push(log);
        } catch (err) {
          const log = await prisma.notificationLog.create({
            data: {
              companyId: input.companyId,
              recipientUserId: target.userId ?? null,
              recipientEmployeeId: target.employeeId ?? null,
              recipientMobile: target.mobileNumber,
              channel: NotificationChannel.SMS,
              eventType: input.eventType,
              referenceModule: input.referenceModule,
              referenceId: input.referenceId,
              subject: input.subject,
              body: input.bodyText,
              status: NotificationDeliveryStatus.FAILED,
              errorMessage: err instanceof Error ? err.message : 'SMS delivery error',
            },
            select: { id: true, channel: true, status: true },
          });
          failedCount += 1;
          createdLogs.push(log);
        }
      }
    }
  }

  return { sentCount, failedCount, logs: createdLogs };
}

export async function listMyNotifications(
  prisma: PrismaClient,
  actor: AuthContext,
  query: {
    page: number;
    limit: number;
    channel?: NotificationChannel;
    referenceModule?: string;
    unreadOnly?: boolean;
  },
) {
  const skip = (query.page - 1) * query.limit;
  const where = {
    companyId: actor.companyId,
    recipientUserId: actor.userId,
    ...(query.channel ? { channel: query.channel } : {}),
    ...(query.referenceModule ? { referenceModule: query.referenceModule } : {}),
    ...(query.unreadOnly ? { isRead: false } : {}),
  };

  const [total, items] = await prisma.$transaction([
    prisma.notificationLog.count({ where }),
    prisma.notificationLog.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip,
      take: query.limit,
    }),
  ]);

  return {
    items,
    pagination: {
      page: query.page,
      limit: query.limit,
      total,
      totalPages: Math.max(1, Math.ceil(total / query.limit)),
    },
  };
}

export async function markNotificationRead(
  prisma: PrismaClient,
  actor: AuthContext,
  notificationId: string,
) {
  const existing = await prisma.notificationLog.findFirst({
    where: {
      id: notificationId,
      companyId: actor.companyId,
      recipientUserId: actor.userId,
    },
  });
  if (!existing) {
    throw new NotFoundError('Notification not found', 'NOTIFICATION_NOT_FOUND');
  }
  return prisma.notificationLog.update({
    where: { id: existing.id },
    data: { isRead: true, readAt: existing.readAt ?? new Date() },
  });
}
