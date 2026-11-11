import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';

const MIGRATION_PATH = path.resolve(
  __dirname,
  '../prisma/migrations/20261111083500_add_payment_record_paid_date_and_transaction_ref/migration.sql',
);
const ROLLBACK_PATH = path.resolve(
  __dirname,
  '../prisma/migrations/20261111083500_add_payment_record_paid_date_and_transaction_ref/rollback.sql',
);
const SCHEMA_PATH = path.resolve(__dirname, '../prisma/schema.prisma');
const MIGRATIONS_DIR = path.resolve(__dirname, '../prisma/migrations');

describe('PaymentRecord paidDate & transactionRef Schema Drift Regression Tests', () => {
  it('1. Migration adds paidDate TIMESTAMP(3) and transactionRef TEXT idempotently', () => {
    const sql = fs.readFileSync(MIGRATION_PATH, 'utf8');
    assert.match(sql, /ALTER TABLE public\."PaymentRecord"/i);
    assert.match(sql, /ADD COLUMN IF NOT EXISTS "paidDate"\s+TIMESTAMP\(3\)/i);
    assert.match(sql, /ADD COLUMN IF NOT EXISTS "transactionRef"\s+TEXT/i);
  });

  it('2. Rollback drops only paidDate and transactionRef without touching RLS or other columns', () => {
    const rollback = fs.readFileSync(ROLLBACK_PATH, 'utf8');
    assert.match(rollback, /ALTER TABLE public\."PaymentRecord"/i);
    assert.match(rollback, /DROP COLUMN IF EXISTS "paidDate"/i);
    assert.match(rollback, /DROP COLUMN IF EXISTS "transactionRef"/i);
    assert.doesNotMatch(rollback, /DISABLE ROW LEVEL SECURITY/i);
    assert.doesNotMatch(rollback, /DROP POLICY/i);
  });

  it('3. Every scalar column on model PaymentRecord in schema.prisma exists in prisma/migrations SQL', () => {
    const schema = fs.readFileSync(SCHEMA_PATH, 'utf8');
    const modelMatch = schema.match(/model PaymentRecord \{([\s\S]*?)\n\}/);
    assert.ok(modelMatch, 'model PaymentRecord must exist in schema.prisma');

    const scalarFields = modelMatch[1]
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l && !l.startsWith('//') && !l.startsWith('@@'))
      .map((l) => l.split(/\s+/))
      .filter((parts) => parts.length >= 2 && !parts[1].startsWith('Booking') && !parts[1].startsWith('PaymentAllocation'))
      .map((parts) => parts[0]);

    const allMigrationSql = fs
      .readdirSync(MIGRATIONS_DIR)
      .sort()
      .map((dir) => path.join(MIGRATIONS_DIR, dir, 'migration.sql'))
      .filter((f) => fs.existsSync(f))
      .map((f) => fs.readFileSync(f, 'utf8'))
      .join('\n');

    for (const field of scalarFields) {
      assert.ok(
        allMigrationSql.includes(`"${field}"`),
        `PaymentRecord field "${field}" in schema.prisma must be defined in prisma/migrations`,
      );
    }
  });
});

