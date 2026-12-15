import { createApp } from './app';
import { getEnv } from './config/env';
import { prisma } from './db/prisma';
import { startScheduledJobWorker } from './modules/workflow/scheduler.service';
import { createDefaultEmailSender } from './services/email.service';
import { createDefaultSmsSender, SmsOtpSender } from './services/sms.service';

async function main(): Promise<void> {
  const env = getEnv();
  const emailSender = createDefaultEmailSender();
  const smsSender = createDefaultSmsSender();
  const otpSender = new SmsOtpSender(smsSender);
  const app = createApp({ prisma, otpSender, emailSender, smsSender });
  const stopScheduler = startScheduledJobWorker(prisma, { emailSender, smsSender });

  const server = app.listen(env.PORT, () => {
    console.info(`${env.APP_NAME} backend listening on port ${env.PORT}`);
  });

  const shutdown = async () => {
    stopScheduler();
    server.close(async () => {
      await prisma.$disconnect();
      process.exit(0);
    });
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch(async (error) => {
  console.error('Failed to start server:', error);
  await prisma.$disconnect();
  process.exit(1);
});
