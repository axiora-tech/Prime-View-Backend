/// <reference types="node" />
import { PrismaClient } from '@prisma/client';
import * as fs from 'fs';
import * as path from 'path';

const prisma = new PrismaClient({
  datasources: {
    db: {
      url: process.env.DIRECT_URL || process.env.DATABASE_URL,
    },
  },
});

async function main() {
  console.log('--- Production Seed: Restoring Clean Baseline State ---');

  const blocksFile = path.join(__dirname, 'data', 'blocks_backup.json');
  const plotsFile = path.join(__dirname, 'data', 'all_1630_plots_backup.json');
  const adminFile = path.join(__dirname, 'data', 'admin_backup.json');
  const contentFile = path.join(__dirname, 'data', 'content_blocks_backup.json');

  // 1. Blocks
  if (fs.existsSync(blocksFile)) {
    const blocks = JSON.parse(fs.readFileSync(blocksFile, 'utf8'));
    for (const b of blocks) {
      await prisma.block.upsert({
        where: { id: b.id },
        update: { name: b.name, description: b.description, totalPlots: b.totalPlots },
        create: { id: b.id, name: b.name, description: b.description, totalPlots: b.totalPlots },
      });
    }
    console.log(`✓ Upserted ${blocks.length} blocks.`);
  }

  // 2. Super Admin User
  if (fs.existsSync(adminFile)) {
    const admins = JSON.parse(fs.readFileSync(adminFile, 'utf8'));
    await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SELECT set_config('app.current_role', 'super_admin', true);`);
      for (const adm of admins) {
        await tx.adminUser.upsert({
          where: { username: adm.username },
          update: {
            fullName: adm.fullName,
            email: adm.email,
            passwordHash: adm.passwordHash,
            role: adm.role,
            status: adm.status,
            permissions: adm.permissions,
            failedLoginAttempts: 0,
            lockedUntil: null,
          },
          create: {
            id: adm.id,
            username: adm.username,
            fullName: adm.fullName,
            email: adm.email,
            passwordHash: adm.passwordHash,
            role: adm.role,
            status: adm.status,
            permissions: adm.permissions,
            failedLoginAttempts: 0,
          },
        });
      }
    });
    console.log(`✓ Upserted super admin.`);
  }

  // 3. Plots
  if (fs.existsSync(plotsFile)) {
    const plots = JSON.parse(fs.readFileSync(plotsFile, 'utf8'));
    console.log(`Seeding ${plots.length} plots...`);
    const cleanPlots = plots.map((p: any) => ({
      id: p.id,
      blockId: p.blockId,
      plotNumber: p.plotNumber,
      plotType: p.plotType,
      category: p.category,
      amenityName: p.amenityName || null,
      size: p.size,
      price: p.price,
      status: 'available',
      isAdjustment: false,
      currentOwnerId: null,
      version: 0,
    }));

    const result = await prisma.plot.createMany({
      data: cleanPlots,
      skipDuplicates: true,
    });
    console.log(`✓ Inserted ${result.count} plots (skipDuplicates=true).`);
  }

  // 4. Content Blocks
  if (fs.existsSync(contentFile)) {
    const content = JSON.parse(fs.readFileSync(contentFile, 'utf8'));
    for (const c of content) {
      await prisma.contentBlock.upsert({
        where: { id: c.id },
        update: {
          section: c.section,
          title: c.title,
          subtitle: c.subtitle,
          content: c.content,
          metadata: c.metadata,
          version: { increment: 1 },
        },
        create: {
          id: c.id,
          section: c.section,
          title: c.title,
          subtitle: c.subtitle,
          content: c.content,
          metadata: c.metadata,
          version: 1,
        },
      });
    }
    console.log(`✓ Upserted ${content.length} content blocks.`);
  }

  console.log('--- Production Baseline Seed Completed Successfully ---');
}

main()
  .catch((e) => {
    console.error('Seed error:', e);
    process.exit(1);
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
