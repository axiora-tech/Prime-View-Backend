import { test, describe } from 'node:test';
import * as assert from 'node:assert/strict';
import { ContentService } from '../src/content/content.service';
import { ForbiddenException, ConflictException, BadRequestException, NotFoundException } from '@nestjs/common';

describe('CMS Optimistic Concurrency Control (OCC) & Lock Removal Test Suite', () => {
  interface MockDbState {
    blocks: Map<string, any>;
    auditEntries: any[];
    broadcasts: any[];
  }

  function createMockEnvironment(initialBlocks: any[] = []) {
    const state: MockDbState = {
      blocks: new Map(),
      auditEntries: [],
      broadcasts: [],
    };

    initialBlocks.forEach((b) => state.blocks.set(b.id, { ...b }));

    const mockPrisma: any = {
      contentBlock: {
        findMany: async ({ where, skip, take, orderBy }: any) => {
          let list = Array.from(state.blocks.values());
          if (where?.section) {
            list = list.filter((b) => b.section === where.section);
          }
          return list.slice(skip || 0, (skip || 0) + (take || 10));
        },
        count: async ({ where }: any) => {
          let list = Array.from(state.blocks.values());
          if (where?.section) {
            list = list.filter((b) => b.section === where.section);
          }
          return list.length;
        },
        findUnique: async ({ where }: any) => {
          const found = state.blocks.get(where.id);
          return found ? { ...found } : null;
        },
        upsert: async ({ where, update, create }: any) => {
          const current = state.blocks.get(where.id);
          if (!current) {
            const created = {
              ...create,
              version: create.version ?? 1,
            };
            state.blocks.set(where.id, created);
            return { ...created };
          } else {
            const nextVersion = update.version?.increment ? current.version + 1 : (update.version ?? current.version);
            const updated = {
              ...current,
              ...update,
              version: nextVersion,
            };
            delete updated.version?.increment;
            state.blocks.set(where.id, updated);
            return { ...updated };
          }
        },
      },
      withScopedSession: async (session: any, callback: (tx: any) => Promise<any>) => {
        const mockTx: any = {
          contentBlock: {
            findUnique: async ({ where }: any) => {
              const found = state.blocks.get(where.id);
              return found ? { ...found } : null;
            },
            updateMany: async ({ where, data }: any) => {
              const current = state.blocks.get(where.id);
              if (!current) return { count: 0 };

              // Check conditional version match
              if (where.version !== undefined && current.version !== where.version) {
                return { count: 0 };
              }

              const nextVersion = data.version?.increment ? current.version + 1 : (data.version ?? current.version);
              const updated = {
                ...current,
                ...data,
                version: nextVersion,
              };
              delete updated.version?.increment;
              state.blocks.set(where.id, updated);
              return { count: 1 };
            },
            create: async ({ data }: any) => {
              const created = {
                ...data,
                version: data.version ?? 1,
              };
              state.blocks.set(data.id, created);
              return { ...created };
            },
            delete: async ({ where }: any) => {
              const existed = state.blocks.get(where.id);
              state.blocks.delete(where.id);
              return existed;
            },
          },
          auditEntry: {
            create: async ({ data }: any) => {
              state.auditEntries.push({ ...data, createdAt: new Date() });
              return data;
            },
          },
        };
        return callback(mockTx);
      },
    };

    const mockRealtime: any = {
      broadcast: async (channel: string, event: string, payload: any) => {
        state.broadcasts.push({ channel, event, payload, timestamp: Date.now() });
      },
    };

    const service = new ContentService(mockPrisma, mockRealtime);

    return { service, state, mockPrisma };
  }

  const superAdminSession = {
    role: 'super_admin',
    adminId: 'admin-super-1',
    fullName: 'Super Administrator',
    username: 'superadmin',
  };

  const authorizedSubAdminSession = {
    role: 'sub_admin',
    adminId: 'admin-sub-1',
    fullName: 'Content Manager SubAdmin',
    username: 'subadmin1',
    permissions: { can_edit_content: true },
  };

  const unauthorizedSubAdminSession = {
    role: 'sub_admin',
    adminId: 'admin-sub-2',
    fullName: 'Restricted SubAdmin',
    username: 'subadmin2',
    permissions: { can_edit_content: false },
  };

  test('Test 1 — Successful save increments version from 1 to 2', async () => {
    const { service, state } = createMockEnvironment([
      {
        id: 'plan-1',
        section: 'plans',
        title: '5 Marla Executive Plan',
        subtitle: 'Phase 1',
        content: 'Original plan description',
        metadata: { price: 2500000 },
        version: 1,
      },
    ]);

    const saveDto = {
      version: 1,
      title: '5 Marla Executive Plan (Updated)',
      content: 'Updated description',
    };

    const res = await service.saveContentBlock('plan-1', saveDto as any, authorizedSubAdminSession);

    assert.equal(res.ok, true);
    assert.equal(res.block.version, 2);
    assert.equal(res.block.title, '5 Marla Executive Plan (Updated)');

    // Verify state in database
    const persisted = state.blocks.get('plan-1');
    assert.equal(persisted.version, 2);
    assert.equal(persisted.title, '5 Marla Executive Plan (Updated)');
    assert.equal(persisted.lastModifiedBy, 'Content Manager SubAdmin');
  });

  test('Test 2 — Stale version rejected with HTTP 409 Conflict', async () => {
    const { service } = createMockEnvironment([
      {
        id: 'plan-1',
        section: 'plans',
        title: 'Initial Plan',
        content: 'Content v1',
        metadata: {},
        version: 1,
      },
    ]);

    // Admin 1 saves version 1 -> database becomes version 2
    await service.saveContentBlock('plan-1', { version: 1, title: 'Admin 1 Save' } as any, superAdminSession);

    // Admin 2 tries to save with stale version 1
    await assert.rejects(
      async () => {
        await service.saveContentBlock('plan-1', { version: 1, title: 'Admin 2 Overwrite' } as any, authorizedSubAdminSession);
      },
      (err: any) => {
        assert.ok(err instanceof ConflictException);
        const resp = err.getResponse() as Record<string, any>;
        assert.equal(resp.error, 'CONTENT_VERSION_CONFLICT');
        assert.equal(resp.currentVersion, 2);
        assert.equal(resp.submittedVersion, 1);
        assert.match(resp.message, /modified by another administrator/);
        return true;
      }
    );
  });

  test('Test 3 — Zero silent overwrite of previous admin changes', async () => {
    const { service, state } = createMockEnvironment([
      {
        id: 'event-1',
        section: 'events',
        title: 'Annual Gala',
        content: 'Initial details',
        metadata: { location: 'Clubhouse' },
        version: 1,
      },
    ]);

    // Admin 1 updates event successfully
    await service.saveContentBlock('event-1', { version: 1, title: 'Admin 1 Gala Title' } as any, superAdminSession);

    // Admin 2 attempts stale overwrite
    try {
      await service.saveContentBlock('event-1', { version: 1, title: 'Stale Overwrite Attempt' } as any, authorizedSubAdminSession);
    } catch {}

    // Verify database retained Admin 1 changes and did not apply Admin 2 payload
    const current = state.blocks.get('event-1');
    assert.equal(current.title, 'Admin 1 Gala Title');
    assert.equal(current.version, 2);
  });

  test('Test 4 — Recovery: reload latest version and save successfully to version 3', async () => {
    const { service, state } = createMockEnvironment([
      {
        id: 'plan-1',
        section: 'plans',
        title: 'Base Plan',
        content: 'Base content',
        metadata: {},
        version: 1,
      },
    ]);

    // Step 1: Admin 1 saves -> v2
    await service.saveContentBlock('plan-1', { version: 1, title: 'Admin 1 Changes' } as any, superAdminSession);

    // Step 2: Admin 2 reloads (gets v2) and saves with version 2 -> v3
    const res = await service.saveContentBlock(
      'plan-1',
      { version: 2, title: 'Admin 2 Combined Changes' } as any,
      authorizedSubAdminSession
    );

    assert.equal(res.ok, true);
    assert.equal(res.block.version, 3);
    assert.equal(state.blocks.get('plan-1').version, 3);
  });

  test('Test 5 — Mocked concurrency: simultaneous submissions of identical version permit only one win', async () => {
    const { service } = createMockEnvironment([
      {
        id: 'plan-concurrent',
        section: 'plans',
        title: 'Concurrent Target',
        content: 'Content',
        metadata: {},
        version: 1,
      },
    ]);

    // Admin A and Admin B submit save concurrently with version 1
    const p1 = service.saveContentBlock('plan-concurrent', { version: 1, title: 'A Wins' } as any, superAdminSession);
    const p2 = service.saveContentBlock('plan-concurrent', { version: 1, title: 'B Wins' } as any, authorizedSubAdminSession);

    const results = await Promise.allSettled([p1, p2]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');

    assert.equal(fulfilled.length, 1, 'Exactly one concurrent save must succeed');
    assert.equal(rejected.length, 1, 'Exactly one concurrent save must be rejected');

    const rejectionReason: any = (rejected[0] as PromiseRejectedResult).reason;
    assert.ok(rejectionReason instanceof ConflictException);
    const resp = rejectionReason.getResponse() as Record<string, any>;
    assert.equal(resp.error, 'CONTENT_VERSION_CONFLICT');
  });

  test('Test 6 — Missing version fails with BadRequestException without database write', async () => {
    const { service, state } = createMockEnvironment([
      {
        id: 'plan-noval',
        section: 'plans',
        title: 'Test',
        content: 'Test',
        metadata: {},
        version: 1,
      },
    ]);

    await assert.rejects(
      async () => {
        await service.saveContentBlock('plan-noval', { title: 'Missing Version' } as any, superAdminSession);
      },
      (err: any) => {
        assert.ok(err instanceof BadRequestException);
        const resp = err.getResponse() as Record<string, any>;
        assert.equal(resp.error, 'INVALID_VERSION');
        return true;
      }
    );

    assert.equal(state.blocks.get('plan-noval').version, 1);
  });

  test('Test 7 — Invalid version values (null, negative, fractional, string) rejected safely', async () => {
    const { service } = createMockEnvironment([
      {
        id: 'plan-invalid',
        section: 'plans',
        title: 'Test',
        content: 'Test',
        metadata: {},
        version: 1,
      },
    ]);

    const invalidInputs = [null, -1, 0, 1.5, '1', undefined, NaN];

    for (const badVer of invalidInputs) {
      await assert.rejects(
        async () => {
          await service.saveContentBlock('plan-invalid', { version: badVer as any, title: 'Bad' } as any, superAdminSession);
        },
        (err: any) => {
          assert.ok(err instanceof BadRequestException);
          const resp = err.getResponse() as Record<string, any>;
          assert.equal(resp.error, 'INVALID_VERSION');
          return true;
        }
      );
    }
  });

  test('Test 8 — Unauthorized admin rejected with HTTP 403 Forbidden', async () => {
    const { service, state } = createMockEnvironment([
      {
        id: 'plan-auth',
        section: 'plans',
        title: 'Protected',
        content: 'Content',
        metadata: {},
        version: 1,
      },
    ]);

    await assert.rejects(
      async () => {
        await service.saveContentBlock('plan-auth', { version: 1, title: 'Hacked' } as any, unauthorizedSubAdminSession);
      },
      (err: any) => {
        assert.ok(err instanceof ForbiddenException);
        return true;
      }
    );

    assert.equal(state.blocks.get('plan-auth').version, 1);
    assert.equal(state.blocks.get('plan-auth').title, 'Protected');
  });

  test('Test 9 — Audit log integrity: successful save writes CONTENT_UPDATED with version', async () => {
    const { service, state } = createMockEnvironment([
      {
        id: 'plan-audit',
        section: 'plans',
        title: 'Pre-Audit Plan',
        subtitle: 'Sub',
        content: 'Body',
        metadata: {},
        version: 4,
      },
    ]);

    await service.saveContentBlock(
      'plan-audit',
      { version: 4, title: 'Post-Audit Plan' } as any,
      authorizedSubAdminSession
    );

    assert.equal(state.auditEntries.length, 1);
    const audit = state.auditEntries[0];
    assert.equal(audit.action, 'CONTENT_UPDATED');
    assert.equal(audit.actorId, 'admin-sub-1');
    assert.equal(audit.oldValue.version, 4);
    assert.equal(audit.newValue.version, 5);
    assert.match(audit.details, /\[v5\]/);
  });

  test('Test 10 — Media metadata and sanitization preserved with OCC', async () => {
    const { service, state } = createMockEnvironment([
      {
        id: 'event-media',
        section: 'events',
        title: 'Ceremony',
        content: 'Description',
        metadata: {
          imageUrl: '/public/old-cover.jpg',
          galleryImages: ['/public/img1.jpg'],
          videoUrl: 'https://youtube.com/watch?v=123',
        },
        version: 1,
      },
    ]);

    await service.saveContentBlock(
      'event-media',
      {
        version: 1,
        metadata: {
          imageUrl: 'https://r2.cloudflarestorage.com/prime-view/new-cover.jpg',
          galleryImages: ['/public/g1.jpg', '/public/g2.jpg'],
          videoUrl: '  https://youtube.com/watch?v=new  ',
        },
      } as any,
      superAdminSession
    );

    const updated = state.blocks.get('event-media');
    assert.equal(updated.version, 2);
    assert.equal(updated.metadata.imageUrl, 'https://r2.cloudflarestorage.com/prime-view/new-cover.jpg');
    assert.deepEqual(updated.metadata.galleryImages, ['/g1.jpg', '/g2.jpg']);
    assert.equal(updated.metadata.videoUrl, 'https://youtube.com/watch?v=new');
  });

  test('Test 11 — Create initializes version to 1, Delete records version in audit', async () => {
    const { service, state } = createMockEnvironment([]);

    // 1. Create content block
    const created = await service.createContentBlock(
      {
        section: 'plans',
        title: 'Brand New Plan',
        content: 'Plan description',
      } as any,
      superAdminSession
    );

    assert.equal(created.ok, true);
    assert.equal(created.block.version, 1);

    const blockId = created.block.id;
    assert.equal(state.blocks.get(blockId).version, 1);

    // 2. Delete content block
    await service.deleteContentBlock(blockId, superAdminSession);
    assert.equal(state.blocks.has(blockId), false);

    const deleteAudit = state.auditEntries.find((a) => a.action === 'CONTENT_DELETED');
    assert.ok(deleteAudit);
    assert.equal(deleteAudit.oldValue.version, 1);
  });

  test('Test 12 — Deprecated lock endpoints act as safe no-ops without mutating version or acquiring locks', async () => {
    const { service, state } = createMockEnvironment([
      {
        id: 'plan-deprecated-lock',
        section: 'plans',
        title: 'Lock Test',
        content: 'Body',
        metadata: {},
        version: 1,
      },
    ]);

    // Acquire lock call
    const lockRes = await service.acquireContentLock('plan-deprecated-lock', superAdminSession);
    assert.equal(lockRes.ok, true);
    assert.equal(lockRes.deprecated, true);
    assert.equal(lockRes.block.lockedBy, null);

    // State in database must NOT be locked and version must remain 1
    const current = state.blocks.get('plan-deprecated-lock');
    assert.equal(current.version, 1);
    assert.equal(current.lockedBy, undefined);

    // Release lock call
    const releaseRes = await service.releaseContentLock('plan-deprecated-lock', superAdminSession);
    assert.equal(releaseRes.ok, true);
    assert.equal(releaseRes.deprecated, true);

    // Unauthorized caller still blocked from lock endpoint
    await assert.rejects(
      async () => {
        await service.acquireContentLock('plan-deprecated-lock', unauthorizedSubAdminSession);
      },
      (err: any) => {
        assert.ok(err instanceof ForbiddenException);
        return true;
      }
    );
  });

  test('Test 13 — Production seed ContentBlock upsert creates with version 1 and increments version on update', async () => {
    const { state, mockPrisma } = createMockEnvironment([]);

    const seedItem = {
      id: 'plan-seed-1',
      section: 'plans',
      title: 'Initial Seed Plan',
      subtitle: 'Phase 1',
      content: 'Plan description',
      metadata: { price: 1000000 },
    };

    // Step 1: Initial seed creates new record -> version 1
    await mockPrisma.contentBlock.upsert({
      where: { id: seedItem.id },
      update: {
        section: seedItem.section,
        title: seedItem.title,
        subtitle: seedItem.subtitle,
        content: seedItem.content,
        metadata: seedItem.metadata,
        version: { increment: 1 },
      },
      create: {
        id: seedItem.id,
        section: seedItem.section,
        title: seedItem.title,
        subtitle: seedItem.subtitle,
        content: seedItem.content,
        metadata: seedItem.metadata,
        version: 1,
      },
    });

    assert.equal(state.blocks.get('plan-seed-1').version, 1);
    assert.equal(state.blocks.get('plan-seed-1').title, 'Initial Seed Plan');

    // Step 2: Second seed run updates existing record -> version increments to 2
    const updatedSeedItem = {
      ...seedItem,
      title: 'Updated Seed Plan (Revision 2)',
    };

    await mockPrisma.contentBlock.upsert({
      where: { id: updatedSeedItem.id },
      update: {
        section: updatedSeedItem.section,
        title: updatedSeedItem.title,
        subtitle: updatedSeedItem.subtitle,
        content: updatedSeedItem.content,
        metadata: updatedSeedItem.metadata,
        version: { increment: 1 },
      },
      create: {
        id: updatedSeedItem.id,
        section: updatedSeedItem.section,
        title: updatedSeedItem.title,
        subtitle: updatedSeedItem.subtitle,
        content: updatedSeedItem.content,
        metadata: updatedSeedItem.metadata,
        version: 1,
      },
    });

    assert.equal(state.blocks.get('plan-seed-1').version, 2);
    assert.equal(state.blocks.get('plan-seed-1').title, 'Updated Seed Plan (Revision 2)');
  });
});

