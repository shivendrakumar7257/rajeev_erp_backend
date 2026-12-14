import nodemailer, { Transporter } from 'nodemailer';
import { getEnv } from '../config/env';

export interface EmailMessage {
  to: string;
  subject: string;
  html: string;
  text: string;
}

export interface EmailSender {
  sendEmail(message: EmailMessage): Promise<void>;
}

export class ConsoleEmailSender implements EmailSender {
  async sendEmail(message: EmailMessage): Promise<void> {
    if (process.env.NODE_ENV !== 'production') {
      console.info(`[EMAIL] To: ${message.to} | Subject: ${message.subject}\n${message.text}`);
    } else {
      console.warn(
        `[EMAIL] No SMTP server configured. Configure SMTP_HOST/SMTP_USER/SMTP_PASS for ${message.to}.`,
      );
    }
  }
}

export class SmtpEmailSender implements EmailSender {
  private readonly transporter: Transporter;
  private readonly fromAddress: string;

  constructor(options: {
    host: string;
    port: number;
    secure: boolean;
    user?: string;
    pass?: string;
    from: string;
  }) {
    this.fromAddress = options.from;
    this.transporter = nodemailer.createTransport({
      host: options.host,
      port: options.port,
      secure: options.secure,
      auth:
        options.user && options.pass
          ? {
              user: options.user,
              pass: options.pass,
            }
          : undefined,
    });
  }

  async sendEmail(message: EmailMessage): Promise<void> {
    await this.transporter.sendMail({
      from: this.fromAddress,
      to: message.to,
      subject: message.subject,
      text: message.text,
      html: message.html,
    });
  }
}

export function createDefaultEmailSender(): EmailSender {
  const env = getEnv();
  if (env.SMTP_HOST) {
    const from = env.SMTP_FROM ?? env.SMTP_USER ?? `no-reply@${env.SMTP_HOST}`;
    return new SmtpEmailSender({
      host: env.SMTP_HOST,
      port: env.SMTP_PORT,
      secure: env.SMTP_SECURE,
      user: env.SMTP_USER,
      pass: env.SMTP_PASS,
      from,
    });
  }
  return new ConsoleEmailSender();
}
