import readline from 'node:readline/promises';
import { stdin as inputStream, stdout as outputStream } from 'node:process';
import { z } from 'zod';
import { getEnv } from '../config/env';
import { prisma } from '../db/prisma';
import { hasSuperAdmin, performOneTimeSetup } from '../services/setup.service';
import { SetupAlreadyCompletedError } from '../utils/errors';
import {
  emailSchema,
  gstNumberSchema,
  mobileSchema,
  passwordSchema,
} from '../utils/validation';

async function promptValidated(
  rl: readline.Interface,
  label: string,
  schema: z.ZodTypeAny,
): Promise<string> {
  while (true) {
    const answer = await rl.question(`${label}: `);
    const parsed = schema.safeParse(answer);
    if (parsed.success) {
      return parsed.data as string;
    }
    const msg = parsed.error.issues.map((i) => i.message).join('; ');
    console.error(`  Invalid input: ${msg}`);
  }
}

async function promptHiddenPassword(rl: readline.Interface, label: string): Promise<string> {
  if (!inputStream.isTTY) {
    return rl.question(`${label}: `);
  }

  return new Promise((resolve, reject) => {
    outputStream.write(`${label}: `);
    const wasRaw = inputStream.isRaw;
    inputStream.setRawMode(true);
    inputStream.resume();

    let value = '';

    const cleanup = () => {
      inputStream.removeListener('data', onData);
      inputStream.setRawMode(Boolean(wasRaw));
      inputStream.pause();
    };

    const onData = (chunk: Buffer) => {
      const str = chunk.toString('utf8');
      for (const ch of str) {
        if (ch === '\r' || ch === '\n') {
          outputStream.write('\n');
          cleanup();
          resolve(value);
          return;
        }
        if (ch === '\u0003') {
          // Ctrl+C
          outputStream.write('\n');
          cleanup();
          reject(new Error('Setup cancelled by user'));
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          if (value.length > 0) {
            value = value.slice(0, -1);
            outputStream.write('\b \b');
          }
          continue;
        }
        value += ch;
        outputStream.write('*');
      }
    };

    inputStream.on('data', onData);
  });
}

async function promptValidatedPassword(rl: readline.Interface): Promise<string> {
  while (true) {
    const password = await promptHiddenPassword(rl, 'Password');
    const parsed = passwordSchema.safeParse(password);
    if (!parsed.success) {
      const msg = parsed.error.issues.map((i) => i.message).join('; ');
      console.error(`  Invalid password: ${msg}`);
      continue;
    }

    const confirm = await promptHiddenPassword(rl, 'Confirm Password');
    if (password !== confirm) {
      console.error('  Passwords do not match. Please try again.');
      continue;
    }

    return parsed.data;
  }
}

export async function runSetupCli(): Promise<void> {
  getEnv();

  const alreadyExists = await hasSuperAdmin(prisma);
  if (alreadyExists) {
    console.error('Error: Super Admin already exists. Initial setup can only run once.');
    process.exitCode = 1;
    return;
  }

  const rl = readline.createInterface({
    input: inputStream,
    output: outputStream,
  });

  try {
    console.info('\n=== ERP One-Time Initial Setup ===\n');
    console.info('Enter Super Admin Details:');

    const name = await promptValidated(
      rl,
      'Name',
      z.string().trim().min(2, 'Name must be at least 2 characters').max(120),
    );
    const email = await promptValidated(rl, 'Email ID', emailSchema);
    const mobileNumber = await promptValidated(rl, 'Mobile Number', mobileSchema);
    const password = await promptValidatedPassword(rl);

    console.info('\nEnter Company Details:');
    const companyName = await promptValidated(
      rl,
      'Company Name',
      z.string().trim().min(2, 'Company name must be at least 2 characters').max(200),
    );
    const companyAddress = await promptValidated(
      rl,
      'Company Address',
      z.string().trim().min(5, 'Company address must be at least 5 characters').max(500),
    );
    const gstNumber = await promptValidated(rl, 'GST Number', gstNumberSchema);
    const companyContactNumber = await promptValidated(rl, 'Company Contact Number', mobileSchema);
    const companyEmail = await promptValidated(rl, 'Company Email ID', emailSchema);

    const result = await performOneTimeSetup(prisma, {
      superAdmin: {
        name,
        email,
        mobileNumber,
        password,
      },
      company: {
        name: companyName,
        address: companyAddress,
        gstNumber,
        contactNumber: companyContactNumber,
        email: companyEmail,
      },
    });

    console.info('\nSetup completed successfully!');
    console.info(`  Company     : ${result.company.name} (${result.company.gstNumber})`);
    console.info(`  Super Admin : ${result.superAdmin.name} <${result.superAdmin.email}>`);
    console.info('  Notice      : Password change and MFA setup are required on first login.\n');
  } catch (error) {
    if (error instanceof SetupAlreadyCompletedError) {
      console.error(`Error: ${error.message}`);
      process.exitCode = 1;
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    console.error(`Setup failed: ${message}`);
    process.exitCode = 1;
  } finally {
    rl.close();
    await prisma.$disconnect();
  }
}

if (require.main === module) {
  runSetupCli().catch(async (error) => {
    console.error('Setup failed:', error);
    await prisma.$disconnect();
    process.exit(1);
  });
}
