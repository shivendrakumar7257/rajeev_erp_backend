import { getEnv } from '../config/env';
import { OtpSender } from './otp.service';

export interface SmsSender {
  sendSms(mobileNumber: string, message: string): Promise<void>;
}

function maskMobile(mobileNumber: string): string {
  return mobileNumber.length > 4
    ? `${'*'.repeat(mobileNumber.length - 4)}${mobileNumber.slice(-4)}`
    : '****';
}

export class ConsoleSmsSender implements SmsSender {
  async sendSms(mobileNumber: string, message: string): Promise<void> {
    const masked = maskMobile(mobileNumber);
    if (process.env.NODE_ENV !== 'production') {
      console.info(`[SMS] To ${masked}: ${message}`);
    } else {
      console.warn(
        `[SMS] No SMS gateway configured. Configure SMS_WEBHOOK_URL or an SmsSender implementation for ${masked}.`,
      );
    }
  }
}

export class WebhookSmsSender implements SmsSender {
  constructor(
    private readonly webhookUrl: string,
    private readonly authToken?: string,
  ) {}

  async sendSms(mobileNumber: string, message: string): Promise<void> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (this.authToken) {
      headers.Authorization = `Bearer ${this.authToken}`;
    }

    const response = await fetch(this.webhookUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({ to: mobileNumber, message }),
    });

    if (!response.ok) {
      throw new Error(`SMS gateway responded with status ${response.status}`);
    }
  }
}

export class SmsOtpSender implements OtpSender {
  constructor(private readonly smsSender: SmsSender) {}

  async sendOtp(mobileNumber: string, otp: string, expiresInMinutes: number): Promise<void> {
    const { APP_NAME } = getEnv();
    await this.smsSender.sendSms(
      mobileNumber,
      `${APP_NAME} OTP: ${otp}. Valid for ${expiresInMinutes} minutes. Do not share this code.`,
    );
  }
}

export function createDefaultSmsSender(): SmsSender {
  const env = getEnv();
  if (env.SMS_WEBHOOK_URL) {
    return new WebhookSmsSender(env.SMS_WEBHOOK_URL, env.SMS_WEBHOOK_AUTH_TOKEN);
  }
  return new ConsoleSmsSender();
}

export function buildEmployeeCredentialsSms(params: {
  appName: string;
  companyName: string;
  employeeName: string;
  employeeCode: string;
  email: string;
  temporaryPassword: string;
}): string {
  return (
    `Welcome to ${params.companyName} (${params.appName}), ${params.employeeName}! ` +
    `Employee ID: ${params.employeeCode}. ` +
    `Login Email: ${params.email} | Temp Password: ${params.temporaryPassword}. ` +
    `You will be required to change your password on first login.`
  );
}

export function buildPasswordResetSms(params: {
  appName: string;
  name: string;
  employeeCode?: string;
  temporaryPassword: string;
}): string {
  const idPart = params.employeeCode ? ` (${params.employeeCode})` : '';
  return (
    `${params.appName}: Hello ${params.name}${idPart}, your password has been reset. ` +
    `Temp Password: ${params.temporaryPassword}. ` +
    `Please change your password on your next login.`
  );
}
