import path from 'node:path';
import { StorageDriver } from '@prisma/client';
import { NextFunction, Request, Response } from 'express';
import multer from 'multer';
import {
  extractManagedStorageKey,
  getLocalUploadRoot,
  storageService,
  UploadedFileMeta,
} from '../services/storage.service';
import { ValidationError } from './errors';

export const ALLOWED_IMAGE_MIME_TYPES: Record<string, string> = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
};

export const ALLOWED_DOCUMENT_MIME_TYPES: Record<string, string> = {
  'application/pdf': '.pdf',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'application/msword': '.doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'text/plain': '.txt',
};

export const MAX_PHOTO_SIZE_BYTES = 5 * 1024 * 1024; // 5 MB
export const MAX_DOCUMENT_SIZE_BYTES = 10 * 1024 * 1024; // 10 MB

export function getEmployeeUploadDirectory(): string {
  return path.join(getLocalUploadRoot(), 'employees');
}

export function getBranchUploadDirectory(): string {
  return path.join(getLocalUploadRoot(), 'branches');
}

function hasValidMagicSignature(buffer: Buffer, mimeType: string): boolean {
  if (!buffer || buffer.length === 0) {
    return false;
  }

  switch (mimeType) {
    case 'image/png':
      return (
        buffer.length >= 8 &&
        buffer[0] === 0x89 &&
        buffer[1] === 0x50 &&
        buffer[2] === 0x4e &&
        buffer[3] === 0x47 &&
        buffer[4] === 0x0d &&
        buffer[5] === 0x0a &&
        buffer[6] === 0x1a &&
        buffer[7] === 0x0a
      );
    case 'image/jpeg':
    case 'image/jpg':
      return buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
    case 'image/webp':
      return (
        buffer.length >= 12 &&
        buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
        buffer.subarray(8, 12).toString('ascii') === 'WEBP'
      );
    case 'application/pdf':
      return buffer.length >= 5 && buffer.subarray(0, 5).toString('ascii') === '%PDF-';
    case 'application/msword':
      return (
        buffer.length >= 8 &&
        buffer[0] === 0xd0 &&
        buffer[1] === 0xcf &&
        buffer[2] === 0x11 &&
        buffer[3] === 0xe0
      );
    case 'application/vnd.openxmlformats-officedocument.wordprocessingml.document':
      return (
        buffer.length >= 4 &&
        buffer[0] === 0x50 &&
        buffer[1] === 0x4b &&
        buffer[2] === 0x03 &&
        buffer[3] === 0x04
      );
    case 'text/plain':
      return !buffer.includes(0x00);
    default:
      return false;
  }
}

export function validateUploadedFileBuffer(
  file: Express.Multer.File,
  allowedMimeMap: Record<string, string>,
  label: string,
): { mimeType: string; extension: string } {
  const mimeType = file.mimetype.toLowerCase();
  const mappedExt = allowedMimeMap[mimeType];
  if (!mappedExt) {
    throw new ValidationError(
      `Unsupported ${label} file type: ${file.mimetype}`,
      'INVALID_FILE_TYPE',
    );
  }

  const origExt = path.extname(file.originalname || '').toLowerCase();
  if (origExt) {
    const allowedExts = new Set(Object.values(allowedMimeMap));
    const matchesExtension =
      origExt === mappedExt || (origExt === '.jpeg' && mappedExt === '.jpg');
    if (!allowedExts.has(origExt) && origExt !== '.jpeg') {
      throw new ValidationError(
        `${label} file extension does not match allowed formats`,
        'INVALID_FILE_TYPE',
      );
    }
    if (!matchesExtension) {
      throw new ValidationError(
        `${label} file extension does not match declared MIME type`,
        'INVALID_FILE_TYPE',
      );
    }
  }

  if (!file.buffer || file.buffer.length === 0) {
    throw new ValidationError(`Uploaded ${label} file cannot be empty`, 'EMPTY_FILE');
  }

  if (!hasValidMagicSignature(file.buffer, mimeType)) {
    throw new ValidationError(
      `${label} file content does not match declared type ${mimeType}`,
      'INVALID_FILE_SIGNATURE',
    );
  }

  return { mimeType, extension: mappedExt };
}

function createMemoryUploadMiddleware(options: {
  fieldName: string;
  maxFileSizeBytes: number;
  maxSizeLabel: string;
  allowedMimeTypes: Record<string, string>;
  invalidTypeMessage: string;
}) {
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: options.maxFileSizeBytes,
      files: 1,
    },
    fileFilter: (_req, file, cb) => {
      if (!options.allowedMimeTypes[file.mimetype.toLowerCase()]) {
        cb(new ValidationError(options.invalidTypeMessage, 'INVALID_FILE_TYPE'));
        return;
      }
      cb(null, true);
    },
  }).single(options.fieldName);

  return (req: Request, res: Response, next: NextFunction): void => {
    upload(req, res, (err: unknown) => {
      if (!err) {
        next();
        return;
      }
      if (err instanceof multer.MulterError) {
        if (err.code === 'LIMIT_FILE_SIZE') {
          next(
            new ValidationError(
              `Uploaded file must not exceed ${options.maxSizeLabel}`,
              'FILE_TOO_LARGE',
            ),
          );
          return;
        }
        next(new ValidationError(err.message, 'UPLOAD_ERROR'));
        return;
      }
      next(err);
    });
  };
}

export function createEmployeePhotoUploadMiddleware() {
  return createMemoryUploadMiddleware({
    fieldName: 'photo',
    maxFileSizeBytes: MAX_PHOTO_SIZE_BYTES,
    maxSizeLabel: '5 MB',
    allowedMimeTypes: ALLOWED_IMAGE_MIME_TYPES,
    invalidTypeMessage: 'Employee photo must be a JPEG, PNG, or WebP image',
  });
}

export function createEmployeeDocumentUploadMiddleware() {
  return createMemoryUploadMiddleware({
    fieldName: 'file',
    maxFileSizeBytes: MAX_DOCUMENT_SIZE_BYTES,
    maxSizeLabel: '10 MB',
    allowedMimeTypes: ALLOWED_DOCUMENT_MIME_TYPES,
    invalidTypeMessage: 'Document must be PDF, JPG, JPEG, PNG, WebP, DOC, DOCX, or TXT',
  });
}

export function createBranchLogoUploadMiddleware() {
  return createMemoryUploadMiddleware({
    fieldName: 'logo',
    maxFileSizeBytes: MAX_PHOTO_SIZE_BYTES,
    maxSizeLabel: '5 MB',
    allowedMimeTypes: ALLOWED_IMAGE_MIME_TYPES,
    invalidTypeMessage: 'Branch logo must be a JPEG, PNG, or WebP image',
  });
}

export function createDocumentFileUploadMiddleware(fieldName = 'file') {
  return createMemoryUploadMiddleware({
    fieldName,
    maxFileSizeBytes: MAX_DOCUMENT_SIZE_BYTES,
    maxSizeLabel: '10 MB',
    allowedMimeTypes: ALLOWED_DOCUMENT_MIME_TYPES,
    invalidTypeMessage: 'Document must be PDF, JPG, JPEG, PNG, WebP, DOC, DOCX, or TXT',
  });
}

export async function uploadBranchLogoToStorage(
  companyId: string,
  file?: Express.Multer.File,
): Promise<UploadedFileMeta | undefined> {
  if (!file) {
    return undefined;
  }

  const { mimeType, extension } = validateUploadedFileBuffer(
    file,
    ALLOWED_IMAGE_MIME_TYPES,
    'branch logo',
  );

  return storageService.uploadFile({
    folder: `branches/${companyId}/logos`,
    buffer: file.buffer,
    mimeType,
    extension,
    originalName: file.originalname,
  });
}

export async function uploadEmployeePhotoToStorage(
  file?: Express.Multer.File,
): Promise<{ photoUrl: string; storedMeta: UploadedFileMeta } | undefined> {
  if (!file) {
    return undefined;
  }

  const { mimeType, extension } = validateUploadedFileBuffer(
    file,
    ALLOWED_IMAGE_MIME_TYPES,
    'employee photo',
  );

  const storedMeta = await storageService.uploadFile({
    folder: 'employees',
    buffer: file.buffer,
    mimeType,
    extension,
    originalName: file.originalname,
  });

  const photoUrl =
    storedMeta.driver === StorageDriver.LOCAL ? `/uploads/${storedMeta.key}` : storedMeta.key;

  return { photoUrl, storedMeta };
}

export async function removeStoredPhotoSafe(photoUrlOrKey?: string | null): Promise<void> {
  const key = extractManagedStorageKey(photoUrlOrKey);
  if (!key) {
    return;
  }
  try {
    await storageService.deleteFile(key);
  } catch {
    // Ignore cleanup errors
  }
}
