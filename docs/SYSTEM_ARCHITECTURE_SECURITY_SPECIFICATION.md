# Prime View Platform: System Architecture, Security & Financial Specification
### Comprehensive Technical Documentation of the Member & Administrative System

---

## 1. Executive Architecture Summary

The **Prime View Platform** is a purpose-built, high-concurrency real estate ERP and financial management system designed specifically for the operational, regulatory, and financial workflows of modern housing societies in Pakistan.

Unlike generic real estate SaaS platforms or off-the-shelf CRM solutions, Prime View embeds strict legal validation rules, multi-tier cryptographic integrity mechanisms, row-level database security (RLS), and an automated dual-receipt financial processing engine directly into the core application and database schema.

```
┌────────────────────────────────────────────────────────────────────────────────────────────────────────┐
│                                          PRIME VIEW ARCHITECTURE                                       │
│                                                                                                        │
│   ┌────────────────────────┐      ┌────────────────────────┐      ┌────────────────────────────────┐   │
│   │   PUBLIC & MEMBERS     │      │   SOCIETY DESK ADMIN   │      │      SECURITY & VERIFICATION   │   │
│   │                        │      │                        │      │                                │   │
│   │ • Plot Explorer        │      │ • Block-Scoped Admins  │      │ • HMAC-SHA256 Signatures       │   │
│   │ • Online Reservation   │      │ • Manual Cash Slips    │      │ • QR Code Public Verification  │   │
│   │ • Member Portal        │      │ • Digital Slip Audits  │      │ • Idempotency Concurrency Gate │   │
│   │ • Digital Slips Upload │      │ • Waterfall Allocator  │      │ • PostgreSQL RLS Security      │   │
│   │ • Ledger & Schedule    │      │ • Account Strikes & CMS│      │ • Advisory Xact Sweeper Daemon │   │
│   └───────────┬────────────┘      └───────────┬────────────┘      └───────────────┬────────────────┘   │
│               │                               │                                   │                    │
│               └───────────────────────┬───────┴───────────────────────────────────┘                    │
│                                       ▼                                                                │
│                     ┌───────────────────────────────────┐                                              │
│                     │       NestJS Core Engine          │                                              │
│                     │  • Identity-Aware Rate Limiting   │                                              │
│                     │  • Proxy-Trust Address Guard      │                                              │
│                     │  • Single Scoped Transactions     │                                              │
│                     └─────────────────┬─────────────────┘                                              │
│                                       ▼                                                                │
│                     ┌───────────────────────────────────┐                                              │
│                     │     PostgreSQL + Supabase Pro     │                                              │
│                     │  • Supavisor Transaction Pooler   │                                              │
│                     │  • Row-Level Security Policies    │                                              │
│                     │  • Sub-Millisecond Partial Indexes│                                              │
│                     └───────────────────────────────────┘                                              │
└────────────────────────────────────────────────────────────────────────────────────────────────────────┘
```

---

## 2. The Two Receipt Systems: Digital Submissions vs. Society Desk Manual Slips

Financial collection in a housing society involves two fundamentally different flows:
1. **Remote Bank Transfers by Members** (asynchronous, pending review, proof of deposit).
2. **On-Site Cash / Bank Draft Payments at Society Desk** (synchronous, immediately verified, official printed slip).

Prime View implements two distinct, tightly integrated engines to handle both with zero discrepancy.

```
                                    RECEIPT INGESTION PIPELINES
                                    
       MEMBER DIGITAL SUBMISSION                          OFFICER MANUAL PAYMENT RECEIPT
  ┌─────────────────────────────────┐                   ┌─────────────────────────────────┐
  │  Member uploads deposit slip    │                   │ Officer collects Cash/Pay Order │
  │  via Portal or Mobile App       │                   │ at Society Head Office Desk     │
  └────────────────┬────────────────┘                   └────────────────┬────────────────┘
                   ▼                                                     ▼
  ┌─────────────────────────────────┐                   ┌─────────────────────────────────┐
  │ Method B File Upload Validator: │                   │ Authority & Block Validation:   │
  │ • Real MIME Check (Magic Bytes) │                   │ • can_issue_manual_receipts     │
  │ • 5 MB Enforced Limit           │                   │ • Block Assignment Boundary     │
  │ • Rejects Executable Payloads   │                   │ • Idempotency-Key Pre-Lock      │
  └────────────────┬────────────────┘                   └────────────────┬────────────────┘
                   ▼                                                     ▼
  ┌─────────────────────────────────┐                   ┌─────────────────────────────────┐
  │ ReceiptSubmission (Pending):    │                   │ Atomic Execution Transaction:   │
  │ • Regular or Balloon Mode       │                   │ • Booking Row Locked            │
  │ • Outstanding Bill Validation   │                   │ • Reserve Official Slip Number  │
  │ • Drift Detection Snapshot      │                   │ • Create PaymentRecord Row      │
  └────────────────┬────────────────┘                   │ • Compute HMAC & Security Hash  │
                   ▼                                    │ • Create ManualReceipt Record   │
  ┌─────────────────────────────────┐                   │ • Write Immutable AuditEntry    │
  │ Society Officer Verification:   │                   └────────────────┬────────────────┘
  │ • Idempotency Deduplication Gate│                                    │
  │ • Pessimistic Lock (Booking)    │                                    ▼
  │ • Reserve Slip PV-YYYY-XXXXX    │                   ┌─────────────────────────────────┐
  │ • Compute Canonical HMAC-SHA256 │                   │ Realtime Officer Broadcast      │
  │ • Generate Public QR Code URL   │                   │ + Official High-Security A4 Slip│
  │ • Transition to Verified        │                   └─────────────────────────────────┘
  └─────────────────────────────────┘
```

### 2.1 Kind 1: Member Digital Receipt Submissions (`ReceiptSubmission`)
* **Endpoint**: `POST /receipts` $\rightarrow$ `ReceiptsService.submitPaymentReceipt`
* **Workflow**:
  1. **Identity & Ownership Enforcement**: Customer identity is extracted directly from the authenticated JWT session. Any attempt to pass a different `customerId` in the body is intercepted with an `IDOR_FORBIDDEN` exception.
  2. **Method B Upload Verification**: The uploaded file URL is inspected for file existence, 5MB boundary, allowed MIME types (`image/jpeg`, `image/png`, `application/pdf`), and verified against malicious double-extension payloads before entering database transactions.
  3. **Strict Amount & Fee Validation**:
     * **Regular Payment**: Must match the unpaid balance of the target installment bill down to the rupee. Excess payments in regular mode are rejected with a helpful suggestion to choose **Balloon / Bulk**.
     * **Balloon / Bulk Payment**: Evaluated through the proprietary `allocateBalloon` waterfall engine. A balloon payment cannot be lower than the next unpaid bill and cannot exceed the total balance remaining on the plot.
  4. **Replacement & Re-Upload Lifecycle**: If a previous submission was rejected due to blurry images or bank mismatch (`replacesReceiptId`), the system confirms the previous receipt was declined, updates the link chain, and prevents multiple pending replacement receipts.
  5. **Officer Verification & Approval**: An authorized officer (`can_verify_receipts`) reviews the slip in the verification queue. Upon approval:
     * Idempotency row is locked (`FOR UPDATE`).
     * The `Booking` and `PaymentRecord` rows are locked in strict relational order.
     * Slip number `PV-YYYY-XXXXX` is reserved.
     * HMAC-SHA256 signature is calculated.
     * The status transitions to `verified`, updating the customer's ledger in real time.

---

### 2.2 Kind 2: Society Desk Manual Payment Slips (`ManualReceipt`)
* **Endpoint**: `POST /receipts/manual` $\rightarrow$ `ReceiptsService.recordManualPayment`
* **Workflow**:
  1. **Granular Staff Authority**: Requires the explicit `can_issue_manual_receipts` permission on the officer's `AdminUser` account and enforces block assignment boundaries (an officer cannot issue receipts for plots in unassigned blocks).
  2. **Direct Settlement**: Designed for walk-in payments at the society office. The payment is recorded as immediately verified (`PaymentStatus.paid`), eliminating intermediate pending states.
  3. **Flexible Numbering with Collision Resistance**:
     * Supports automatic standard slip generation (`PV-YYYY-XXXXX`).
     * Supports official pre-printed serial books via optional custom `slipNumber` input, with database uniqueness guarantees across both `ManualReceipt` and `ReceiptSubmission`.
  4. **Audit and Voiding Protocol**: If an officer makes a clerical error, a manual receipt cannot be silently deleted. It must pass through the `voidManualReceipt` workflow (`can_void_manual_receipts`), requiring a mandatory reason log, reversing the ledger balance, and writing an immutable audit log.

---

## 3. Cryptographic Security & Anti-Fraud Architecture

Prime View treats payment slips as financial instruments that must withstand tampering, forging, and unauthorized replay.

### 3.1 Tamper-Proof HMAC-SHA256 Digital Fingerprinting
Every verified receipt generates a canonical string representation that binds all financial attributes into an immutable hash:

```typescript
// Canonical String Format (Format Version 1 & 2)
const canonicalString = [
  `receiptId=${receipt.id}`,
  `slipNumber=${slipNumber}`,
  `memberId=${receipt.customerId}`,
  `memberName=${receipt.customer?.fullName}`,
  `membershipNumber=${receipt.customer?.membershipNo}`,
  `amount=${Number(receipt.amount).toFixed(2)}`,
  `paymentDate=${receipt.paymentDate.toISOString()}`,
  `plotNumber=${booking.plot.plotNumber}`,
  `issuedByAdminId=${issuedByAdminId}`,
  `issuedAt=${dbIssuedAt.toISOString()}`
].join('|');

const integrityHash = crypto
  .createHmac('sha256', process.env.RECEIPT_HMAC_SECRET_V1)
  .update(canonicalString)
  .digest('hex');
```

* **Tamper Evident**: If an attacker alters the amount on the slip from PKR 50,000 to PKR 500,000, recalculation of the HMAC fails instantly.
* **Database Snapshotting**: The exact member name, membership number, CNIC last-4, plot number, and block name at the time of issuance are frozen into dedicated snapshot columns (`memberNameSnapshot`, `plotNumberSnapshot`, etc.). Subsequent changes to customer profiles or plot renumbering will never corrupt historical financial slips.

---

### 3.2 Instant Public QR Code Verification (`/verify/:token`)
* **Zero-Knowledge Token**: Each slip generates a high-entropy URL-safe base64 token:
  ```typescript
  const verificationToken = crypto.randomBytes(32).toString('base64url');
  const qrTarget = `https://primeview.pk/verify/${verificationToken}`;
  ```
* **Physical-to-Digital Verification**: Printed A4 slips and PDF downloads embed a QR code pointing to `qrTarget`.
* **Public Authenticity Page**: Anyone (bank officer, buyer, or society auditor) can scan the QR code with a smartphone camera. The system fetches the immutable snapshot and displays a certified verification badge confirming:
  * Official Society Slip Number
  * Exact verified payment amount
  * Plot number & block name
  * Officer timestamp
* **Scrape Protection**: The public verification endpoint is protected by an address-only rate limiter (`@AddressOnlyThrottle`) preventing bot scraping while allowing seamless member verification.

---

### 3.3 Two-Tier Idempotency Engine (`ReceiptApprovalIdempotency`)
Payment networks and browser retries frequently cause duplicate POST requests. Prime View implements an active concurrency gate:
1. **Request Hashing**: Incoming approval requests compute `requestHash = SHA256(JSON.stringify(payload))`.
2. **Pessimistic Key Reservation**: The `Idempotency-Key` header row is inserted or locked (`SELECT 1 ... FOR UPDATE`).
3. **Replay Protection**:
   * If a request with the same key arrives while the first is `PROCESSING`, it is rejected with `409 Conflict`.
   * If a request with the same key arrives with a different body payload, it is rejected with `IDEMPOTENCY_PAYLOAD_MISMATCH`.
   * If a request arrives after completion (`SUCCEEDED`), the cached official response is returned immediately without re-executing ledger writes.

---

## 4. Administrative Role & Boundary Security Model

Prime View implements a strict hierarchical authorization matrix separating duties across society management.

```
┌────────────────────────────────────────────────────────────────────────────────────────┐
│                                 AUTHORIZATION MATRIX                                   │
├─────────────────────────┬──────────────────────┬───────────────────────┬───────────────┤
│ Privilege / Capability  │ Super Administrator  │ Sub-Admin (Officer)   │ Member Account│
├─────────────────────────┼──────────────────────┼───────────────────────┼───────────────┤
│ Master Plan & Blocks    │ Full Access          │ View Assigned Blocks  │ Public Views  │
│ Set Plot Sale Price     │ Full Access          │ If Block Assigned     │ No Access     │
│ Lock / Reserve Plot     │ Yes (Global)         │ Yes (Assigned Blocks) │ No Access     │
│ Complete Member Reg.    │ Yes                  │ If Permission Granted │ Self Portal   │
│ Verify Digital Receipts │ Yes                  │ If Permission Granted │ Upload Only   │
│ Issue Manual Cash Slips │ Yes                  │ If Permission Granted │ View Only     │
│ Void Manual Slips       │ Yes                  │ Specific Void Perm.   │ No Access     │
│ CMS / Content Blocks    │ Full Access          │ If Permission Granted │ Public Views  │
│ Audit Trail Inspection  │ Full Access          │ No Access             │ No Access     │
│ Account Suspension      │ Full Access          │ No Access             │ No Access     │
└─────────────────────────┴──────────────────────┴───────────────────────┴───────────────┘
```

### 4.1 Granular Block Scoping
Sub-admin accounts are bound to specific blocks (e.g., `Block A`, `Block B`). The system enforces:
* **Query-Level Scoping**: Administrative list endpoints filter plots, bookings, and receipt verification queues to the admin's `assignedBlocks`.
* **Mutation Gates**: An admin cannot lock a plot, change pricing, or verify a receipt for a block outside their jurisdiction, even if they manually construct API requests.

### 4.2 Account Burst Flood Protection & 1-Try-Per-15-Min Refill Model
Authentication endpoints are secured against brute-force attacks:
* **Burst Limit**: Maximum 5 attempts within a 30-second sliding window per account identifier.
* **Token Bucket Refill**: Once locked (5 failures), the account does not reset to 5 tries immediately. Instead, tries refill **one at a time every 15 minutes** elapsed, preventing dictionary attacks while ensuring legitimate users regain access quickly.

---

## 5. Housing Society Specific Domain Rules

Generic ERP systems fail in Pakistani real estate because they lack domain-specific housing society mechanics. Prime View encodes these rules directly into the engine:

### 5.1 Pakistani CNIC Validation & Unique Member Merging
* **13-Digit Format**: Validates CNIC format (`XXXXX-XXXXXXX-X`) for both applicant and nominee (`nokCnic`).
* **Member Merge Plan**: If an applicant purchases a second plot using an existing CNIC, the system detects the existing profile, retains their original membership number, links the new booking to their unified account, and merges records without creating duplicate customer accounts.

### 5.2 Town Planning Adjustment Protections
* When society town planners modify plot dimensions or road alignments, a plot is flagged with `isAdjustment = true`.
* The system automatically blocks reservations, booking requests, and sale adjustments until town planning clearance is granted.

### 5.3 Amenity Plot Non-Sellable Rules
* Plots categorized as `category: amenity` (parks, mosques, schools, utility sub-stations) are physically locked from the reservation and booking engines. Any attempt to book an amenity plot throws `AMENITY_NOT_SELLABLE`.

### 5.4 Automatic Strike & Suspension Mechanism
* Customer compliance is monitored via `CustomerStrike`.
* If a customer issues bad checks, submits fraudulent receipts, or violates society bylaws, officers issue strikes with mandatory documentary evidence.
* Upon reaching the maximum strike threshold, the account transitions to `suspended`, immediately blocking portal login and deposit submissions.

---

## 6. Database Engine & Concurrency Optimization

The database layer is hardened for massive concurrent traffic during launch events:

| Component | Technical Implementation | Benefit |
| :--- | :--- | :--- |
| **Prisma Global Singleton** | Exported via `@Global()` [`PrismaModule`](file:///e:/Prime%20View/Prime%20view%20backend/src/prisma/prisma.module.ts) | Prevents NestJS from creating 18 separate connection pools across modules. Eliminates connection pool exhaustion. |
| **Connection Pooling** | Supabase Supavisor Transaction Pooler (`Port 6543`) | Supports thousands of client connections mapped to a controlled database pool. |
| **Row Level Security (RLS)** | PostgreSQL `rls.sql` with `set_config('app.current_role')` | Database-level boundary enforcement preventing unauthorized row access even under application flaws. |
| **Single Scoped Transactions** | Multi-session consolidation (e.g. `submitPaymentReceipt` 7 $\rightarrow$ 1) | Reduces `BEGIN`/`COMMIT` overhead by up to 85% and eliminates connection checkout churn. |
| **Non-Blocking Sweep Indexes** | Partial indexes on `Plot(lockedBy, lockedAt)` and `Reservation(validUntil)` | Sweeper queries run in **0.2 milliseconds** via index scans instead of scanning thousands of rows. |
| **Pessimistic Lock Timeouts** | `SET LOCAL lock_timeout = '2s'` on `FOR UPDATE` queries | Transactions fail fast with clear errors instead of hanging connections during heavy concurrency. |
| **Advisory Transaction Locks** | `pg_try_advisory_xact_lock(882910)` on background sweepers | Ensures only 1 backend replica runs background tasks across horizontally scaled instances. |
| **Decoupled Health Probes** | `/health` (in-memory) vs. `/ready` (15s cached `SELECT 1`) | Prevents monitoring services and load balancers from hammering PostgreSQL with health checks. |

---

## 7. Comparative Analysis: Prime View vs. Standard ERP Systems

| Architectural Dimension | Generic ERP / CRM (Odoo, RealEstate SaaS) | Prime View Platform |
| :--- | :--- | :--- |
| **Receipt Verification** | Simple boolean flag (`is_paid = true`) | Dual-pipeline system (`ReceiptSubmission` vs `ManualReceipt`) with HMAC-SHA256 signatures and QR verification. |
| **Slip Anti-Tampering** | Basic PDF invoice generation | Cryptographic canonical string fingerprinting; QR code leads to public zero-knowledge authenticity portal. |
| **Concurrency & Double Booking** | Optimistic locking or eventual consistency | Pessimistic row locking (`FOR UPDATE`) with 2s timeouts and advisory transaction locks across replicas. |
| **Database Security** | Application-level `WHERE` clauses only | Native PostgreSQL Row Level Security (RLS) policies enforced by session variables. |
| **Installment Mathematics** | Generic amortization formulas | Society-specific waterfall engine supporting downpayments, monthly installments, bi-annual charges, and possession fees with balloon allocation. |
| **Housing Society Rules** | None (requires custom plugins) | Native CNIC 13-digit verification, nominee tracking, town planning adjustment locks, and amenity plot protections. |
| **Audit Compliance** | Periodic audit logs or manual triggers | Immutable `AuditEntry` records with actor snapshots and before/after JSON states written atomically in the same database transaction. |

---

## 8. Summary of Completed Improvements

1. **Prisma Singleton**: Enforced single connection pool across all 18 NestJS modules.
2. **Partial Sweep Indexes**: Sub-millisecond execution for plot lock and reservation expiration sweeps.
3. **Transaction Overhead Reduction**: Consolidated multi-session flows into single scoped transactions with CPU operations (`bcrypt`) moved strictly outside.
4. **Decoupled Probes**: Process liveness (`/health`) decoupled from database traffic; readiness (`/ready`) cached for 15 seconds.
5. **Cross-Platform Readiness**: Fully instrumented and documented for **Vercel Pro**, **Railway Pro**, and **Supabase Pro**.
