import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import { BadRequestException, ForbiddenException, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { StorageService } from '../src/storage/storage.service';

describe('Phase 2: Private Document and Storage Signed URL Authorization Tests', () => {
  // Mock PrismaService for document and receipt verification
  const mockPrisma = {
    customerDocument: {
      findFirst: async ({ where }: any) => {
        const key = where.OR[0].fileUrl;
        if (key === 'doc-own-key.pdf') {
          return {
            id: 'doc-1',
            customerId: 'cust-member-1',
            fileName: 'cnic_front.pdf',
            fileUrl: 'doc-own-key.pdf',
            customer: {
              id: 'cust-member-1',
              bookings: [{ plot: { blockId: 'block-a' } }],
            },
          };
        }
        if (key === 'doc-other-member.pdf') {
          return {
            id: 'doc-2',
            customerId: 'cust-member-2',
            fileName: 'other_cnic.pdf',
            fileUrl: 'doc-other-member.pdf',
            customer: {
              id: 'cust-member-2',
              bookings: [{ plot: { blockId: 'block-b' } }],
            },
          };
        }
        return null;
      },
    },
    receiptSubmission: {
      findFirst: async ({ where }: any) => {
        const key = where.OR[0].receiptFileUrl;
        if (key === 'receipt-own-key.jpg') {
          return {
            id: 'rcpt-1',
            customerId: 'cust-member-1',
            bookingId: 'booking-1',
            receiptFileUrl: 'receipt-own-key.jpg',
          };
        }
        if (key === 'receipt-other-member.jpg') {
          return {
            id: 'rcpt-2',
            customerId: 'cust-member-2',
            bookingId: 'booking-2',
            receiptFileUrl: 'receipt-other-member.jpg',
          };
        }
        return null;
      },
    },
    societyDocument: {
      findFirst: async ({ where }: any) => {
        const key = where.OR[0].fileUrl;
        if (key === 'society-own.pdf') {
          return {
            id: 'soc-1',
            customerId: 'cust-member-1',
            fileUrl: 'society-own.pdf',
          };
        }
        return null;
      },
    },
    booking: {
      findUnique: async ({ where }: any) => {
        if (where.id === 'booking-1') {
          return { id: 'booking-1', plot: { blockId: 'block-a' } };
        }
        if (where.id === 'booking-2') {
          return { id: 'booking-2', plot: { blockId: 'block-b' } };
        }
        return null;
      },
    },
  } as any;

  // Instantiate storage service with mock Prisma
  const storageService = new StorageService(mockPrisma);

  const member1Session = {
    sub: 'cust-member-1',
    customerId: 'cust-member-1',
    role: 'customer',
  };

  const superAdminSession = {
    sub: 'super-admin-1',
    role: 'super_admin',
    username: 'superadmin',
  };

  const subAdminSessionWithScope = {
    sub: 'sub-admin-1',
    role: 'sub_admin',
    permissions: {
      can_view_customers: true,
      can_verify_receipts: true,
    },
    assignedBlocks: ['block-a'],
  };

  const subAdminSessionWithoutPerms = {
    sub: 'sub-admin-2',
    role: 'sub_admin',
    permissions: {},
    assignedBlocks: ['block-a'],
  };

  // 1. Member accesses own customer document
  it('1. Member accesses their own customer document successfully', async () => {
    const res = await storageService.generateSignedViewUrl(
      { bucket: 'customer-documents', key: 'doc-own-key.pdf' },
      member1Session
    );
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.bucket, 'customer-documents');
    assert.strictEqual(typeof res.viewUrl, 'string');
  });

  // 2. Member attempts to access another member's document
  it('2. Member attempting to access another member\'s customer document is rejected with 403', async () => {
    await assert.rejects(
      async () => {
        await storageService.generateSignedViewUrl(
          { bucket: 'customer-documents', key: 'doc-other-member.pdf' },
          member1Session
        );
      },
      (err: any) => {
        assert.strictEqual(err instanceof ForbiddenException, true);
        assert.strictEqual(err.getResponse().error, 'FORBIDDEN');
        assert.strictEqual(err.getResponse().message, 'You can only view your own customer documents.');
        return true;
      }
    );
  });

  // 3. Member accesses own receipt
  it('3. Member accesses their own receipt slip successfully', async () => {
    const res = await storageService.generateSignedViewUrl(
      { bucket: 'receipts', key: 'receipt-own-key.jpg' },
      member1Session
    );
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.bucket, 'receipts');
  });

  // 4. Member attempts to access another member's receipt
  it('4. Member attempting to access another member\'s receipt is rejected with 403', async () => {
    await assert.rejects(
      async () => {
        await storageService.generateSignedViewUrl(
          { bucket: 'receipts', key: 'receipt-other-member.jpg' },
          member1Session
        );
      },
      (err: any) => {
        assert.strictEqual(err instanceof ForbiddenException, true);
        assert.strictEqual(err.getResponse().error, 'FORBIDDEN');
        assert.strictEqual(err.getResponse().message, 'You can only view your own receipts.');
        return true;
      }
    );
  });

  // 5. Member accesses invalid/unregistered bucket
  it('5. Access to invalid/unauthorized bucket is rejected with 400', async () => {
    await assert.rejects(
      async () => {
        await storageService.generateSignedViewUrl(
          { bucket: 'private-admin-vault', key: 'file.pdf' },
          member1Session
        );
      },
      (err: any) => {
        assert.strictEqual(err instanceof BadRequestException, true);
        assert.strictEqual(err.message, 'INVALID_BUCKET');
        return true;
      }
    );
  });

  // 6. Sub-admin accesses a document within assigned scope
  it('6. Sub-admin accesses a customer document within assigned block scope', async () => {
    const res = await storageService.generateSignedViewUrl(
      { bucket: 'customer-documents', key: 'doc-own-key.pdf' },
      subAdminSessionWithScope
    );
    assert.strictEqual(res.ok, true);
  });

  // 7. Sub-admin attempts to access a document outside assigned scope
  it('7. Sub-admin attempting to access document outside assigned block scope is rejected with 403', async () => {
    await assert.rejects(
      async () => {
        await storageService.generateSignedViewUrl(
          { bucket: 'customer-documents', key: 'doc-other-member.pdf' }, // in block-b, sub-admin is assigned to block-a
          subAdminSessionWithScope
        );
      },
      (err: any) => {
        assert.strictEqual(err instanceof ForbiddenException, true);
        assert.strictEqual(err.getResponse().error, 'FORBIDDEN');
        assert.strictEqual(err.getResponse().message, 'Document belongs to a customer outside your assigned blocks.');
        return true;
      }
    );
  });

  // 8. Sub-admin lacking required permissions
  it('8. Sub-admin lacking can_view_customers is rejected with 403', async () => {
    await assert.rejects(
      async () => {
        await storageService.generateSignedViewUrl(
          { bucket: 'customer-documents', key: 'doc-own-key.pdf' },
          subAdminSessionWithoutPerms
        );
      },
      (err: any) => {
        assert.strictEqual(err instanceof ForbiddenException, true);
        assert.strictEqual(err.getResponse().error, 'FORBIDDEN');
        assert.strictEqual(err.getResponse().message, 'Insufficient administrative permissions to view customer documents.');
        return true;
      }
    );
  });

  // 9. Super Admin accesses documents across any block
  it('9. Super Admin accesses authorized documents unconditionally', async () => {
    const res1 = await storageService.generateSignedViewUrl(
      { bucket: 'customer-documents', key: 'doc-other-member.pdf' },
      superAdminSession
    );
    assert.strictEqual(res1.ok, true);

    const res2 = await storageService.generateSignedViewUrl(
      { bucket: 'receipts', key: 'receipt-other-member.jpg' },
      superAdminSession
    );
    assert.strictEqual(res2.ok, true);
  });

  // 10. Unauthenticated user requests signed URL for private bucket
  it('10. Unauthenticated user (no session) requesting private document is rejected with 401', async () => {
    await assert.rejects(
      async () => {
        await storageService.generateSignedViewUrl(
          { bucket: 'customer-documents', key: 'doc-own-key.pdf' },
          null
        );
      },
      (err: any) => {
        assert.strictEqual(err instanceof UnauthorizedException, true);
        assert.strictEqual(err.message, 'Authentication required to access private documents.');
        return true;
      }
    );
  });

  // 11. Invalid or fabricated storage key
  it('11. Fabricated key not in database is rejected with 404', async () => {
    await assert.rejects(
      async () => {
        await storageService.generateSignedViewUrl(
          { bucket: 'customer-documents', key: 'nonexistent-uuid-fabricated.pdf' },
          member1Session
        );
      },
      (err: any) => {
        assert.strictEqual(err instanceof NotFoundException, true);
        assert.strictEqual(err.getResponse().error, 'DOCUMENT_NOT_FOUND');
        return true;
      }
    );
  });

  // 12. Path traversal attempts
  it('12. Path traversal keys are rejected immediately with 400', async () => {
    const traversalKeys = ['../secret.pdf', 'dir/../../passwd', '/leading/slash.png', 'dir\\backslash.jpg'];
    for (const key of traversalKeys) {
      await assert.rejects(
        async () => {
          await storageService.generateSignedViewUrl(
            { bucket: 'customer-documents', key },
            member1Session
          );
        },
        (err: any) => {
          assert.strictEqual(err instanceof BadRequestException, true);
          assert.strictEqual(err.message.includes('PATH_TRAVERSAL_DETECTED'), true);
          return true;
        }
      );
    }
  });

  // 13. Public buckets (content-cms) return public CDN URL without session requirement
  it('13. Public bucket (content-cms) returns public CDN URL immediately without session requirement', async () => {
    const res = await storageService.generateSignedViewUrl(
      { bucket: 'content-cms', key: 'event-banner.jpg' },
      null // unauthenticated
    );
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.bucket, 'content-cms');
    assert.strictEqual(res.viewUrl.includes('/storage/v1/object/public/content-cms/event-banner.jpg'), true);
  });
});

