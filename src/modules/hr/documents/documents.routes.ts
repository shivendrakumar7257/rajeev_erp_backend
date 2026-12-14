import { PrismaClient } from '@prisma/client';
import { NextFunction, Request, Response, Router } from 'express';
import { requireAuth } from '../../../middleware/auth.middleware';
import { getRequestContext } from '../../../services/audit.service';
import { ValidationError } from '../../../utils/errors';
import { createEmployeeDocumentUploadMiddleware } from '../../../utils/upload';
import { parseWithSchema, uuidSchema } from '../../../utils/validation';
import {
  createDocumentCategory,
  deleteDocumentCategory,
  deleteEmployeeDocument,
  downloadEmployeeDocument,
  getEmployeeDocumentById,
  getMyEmployeeDocuments,
  listDocumentCategories,
  listEmployeeDocuments,
  updateDocumentCategory,
  updateEmployeeDocument,
  uploadEmployeeDocument,
} from './documents.service';
import {
  createDocumentCategorySchema,
  downloadDocumentQuerySchema,
  listDocumentCategoriesQuerySchema,
  listEmployeeDocumentsQuerySchema,
  updateDocumentCategorySchema,
  updateEmployeeDocumentSchema,
  uploadEmployeeDocumentSchema,
} from './documents.validation';

function sanitizeDownloadFilename(name: string): string {
  return name.replace(/["\\\r\n]/g, '_').trim() || 'document';
}

export function createDocumentsRouter(prisma: PrismaClient): Router {
  const router = Router();
  const uploadDoc = createEmployeeDocumentUploadMiddleware();

  router.use(requireAuth(prisma));

  // Document Categories
  router.get('/categories', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const query = parseWithSchema(listDocumentCategoriesQuerySchema, req.query);
      const result = await listDocumentCategories(prisma, req.auth!, query.isActive);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.post('/categories', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const input = parseWithSchema(createDocumentCategorySchema, req.body);
      const category = await createDocumentCategory(
        prisma,
        req.auth!,
        input,
        getRequestContext(req),
      );
      res.status(201).json({ category });
    } catch (error) {
      next(error);
    }
  });

  router.patch('/categories/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const categoryId = parseWithSchema(uuidSchema, req.params.id);
      const input = parseWithSchema(updateDocumentCategorySchema, req.body);
      const category = await updateDocumentCategory(
        prisma,
        req.auth!,
        categoryId,
        input,
        getRequestContext(req),
      );
      res.json({ category });
    } catch (error) {
      next(error);
    }
  });

  router.delete('/categories/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const categoryId = parseWithSchema(uuidSchema, req.params.id);
      const result = await deleteDocumentCategory(
        prisma,
        req.auth!,
        categoryId,
        getRequestContext(req),
      );
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  // Self-service documents
  router.get('/me', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const query = parseWithSchema(listEmployeeDocumentsQuerySchema, req.query);
      const result = await getMyEmployeeDocuments(prisma, req.auth!, query);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  // List & Upload Employee Documents
  router.get('/', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const query = parseWithSchema(listEmployeeDocumentsQuerySchema, req.query);
      const result = await listEmployeeDocuments(prisma, req.auth!, query);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.post('/', uploadDoc, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const input = parseWithSchema(uploadEmployeeDocumentSchema, req.body ?? {});
      const document = await uploadEmployeeDocument(
        prisma,
        req.auth!,
        req.file,
        input,
        getRequestContext(req),
      );
      res.status(201).json({ document });
    } catch (error) {
      next(error);
    }
  });

  // Single document operations
  router.get('/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const documentId = parseWithSchema(uuidSchema, req.params.id);
      const document = await getEmployeeDocumentById(prisma, req.auth!, documentId);
      res.json({ document });
    } catch (error) {
      next(error);
    }
  });

  router.get('/:id/signed-url', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const documentId = parseWithSchema(uuidSchema, req.params.id);
      const query = parseWithSchema(downloadDocumentQuerySchema, {
        ...req.query,
        delivery: 'url',
      });
      const result = await downloadEmployeeDocument(
        prisma,
        req.auth!,
        documentId,
        { delivery: 'url', expiresInSeconds: query.expiresInSeconds },
        getRequestContext(req),
      );
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.get('/:id/download', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const documentId = parseWithSchema(uuidSchema, req.params.id);
      const query = parseWithSchema(downloadDocumentQuerySchema, req.query);
      const result = await downloadEmployeeDocument(
        prisma,
        req.auth!,
        documentId,
        query,
        getRequestContext(req),
      );

      if (result.mode === 'url') {
        res.json(result);
        return;
      }

      res.setHeader('Content-Type', result.contentType);
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${sanitizeDownloadFilename(result.filename)}"`,
      );
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.send(result.buffer);
    } catch (error) {
      next(error);
    }
  });

  router.patch('/:id', uploadDoc, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const documentId = parseWithSchema(uuidSchema, req.params.id);
      const input = parseWithSchema(updateEmployeeDocumentSchema, req.body ?? {});
      const document = await updateEmployeeDocument(
        prisma,
        req.auth!,
        documentId,
        input,
        req.file,
        getRequestContext(req),
      );
      res.json({ document });
    } catch (error) {
      next(error);
    }
  });

  router.put('/:id/replace', uploadDoc, async (req: Request, res: Response, next: NextFunction) => {
    try {
      const documentId = parseWithSchema(uuidSchema, req.params.id);
      if (!req.file) {
        throw new ValidationError('Replacement document file is required', 'FILE_REQUIRED');
      }
      const input = parseWithSchema(updateEmployeeDocumentSchema, req.body ?? {});
      const document = await updateEmployeeDocument(
        prisma,
        req.auth!,
        documentId,
        input,
        req.file,
        getRequestContext(req),
      );
      res.json({ document });
    } catch (error) {
      next(error);
    }
  });

  router.delete('/:id', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const documentId = parseWithSchema(uuidSchema, req.params.id);
      const result = await deleteEmployeeDocument(
        prisma,
        req.auth!,
        documentId,
        getRequestContext(req),
      );
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  return router;
}
