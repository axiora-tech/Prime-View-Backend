import { test, describe } from 'node:test';
import * as assert from 'node:assert/strict';
import { CustomersService } from '../src/customers/customers.service';
import { BookingRequestsService } from '../src/booking-requests/booking-requests.service';
import { PlotsService } from '../src/plots/plots.service';
import { StorageService } from '../src/storage/storage.service';
import { PlotStatus, PaymentType, FeeType, PaymentStatus, DocumentType } from '@prisma/client';

describe('Disputed Plot Workflow & Quick Booking Comprehensive Test Suite', () => {
  // Store simulation
  let customers: any[] = [];
  let plots: any[] = [];
  let bookings: any[] = [];
  let paymentRecords: any[] = [];
  let plotStatusHistory: any[] = [];
  let bookingRequests: any[] = [];
  let customerDocuments: any[] = [];
  let auditEntries: any[] = [];
  let lockedPlotIds: string[] = [];

  const superAdminSession = {
    role: 'super_admin',
    adminId: 'admin-super-1',
    fullName: 'Super Administrator',
    username: 'superadmin',
    permissions: {
      can_book: true,
      can_reserve: true,
      can_view_customers: true,
      can_create_customer: true,
      can_view_master_plan: true,
    },
  };

  const subAdminSession = {
    role: 'sub_admin',
    adminId: 'admin-sub-1',
    fullName: 'Sub Admin Test',
    username: 'subadmin',
    assignedBlocks: ['block-a'],
    permissions: {
      can_book: true,
      can_reserve: true,
      can_view_customers: true,
      can_create_customer: true,
      can_view_master_plan: true,
    },
  };

  const createMockPrisma = () => ({
    withScopedSession: async (session: any, fn: any) => {
      const tx: any = {
        customer: {
          findUnique: async ({ where }: any) => {
            const c = customers.find((x) => x.id === where.id);
            return c ? { ...c } : null;
          },
          findFirst: async ({ where }: any) => {
            if (where.OR) {
              for (const condition of where.OR) {
                if (condition.cnic) {
                  const match = customers.find((x) => x.cnic === condition.cnic);
                  if (match) return { ...match };
                }
              }
            }
            if (where.membershipNo?.equals) {
              const match = customers.find(
                (x) => x.membershipNo?.toLowerCase() === where.membershipNo.equals.toLowerCase()
              );
              return match ? { ...match } : null;
            }
            return null;
          },
          create: async ({ data }: any) => {
            const row = { id: data.id || `cust-${Date.now()}`, ...data };
            customers.push(row);
            return { ...row };
          },
          update: async ({ where, data }: any) => {
            const idx = customers.findIndex((x) => x.id === where.id);
            if (idx === -1) throw new Error('Customer not found');
            customers[idx] = { ...customers[idx], ...data };
            return { ...customers[idx] };
          },
        },
        plot: {
          findUnique: async ({ where }: any) => {
            const p = plots.find((x) => x.id === where.id);
            return p ? { ...p } : null;
          },
          findMany: async ({ where }: any) => {
            let res = [...plots];
            if (where.status?.in) {
              res = res.filter((p) => where.status.in.includes(p.status));
            } else if (where.status) {
              res = res.filter((p) => p.status === where.status);
            }
            if (where.disputeCustomerId !== undefined) {
              res = res.filter((p) => p.disputeCustomerId === where.disputeCustomerId);
            }
            if (where.preDisputeStatus?.not === null) {
              res = res.filter((p) => p.preDisputeStatus != null);
            }
            if (where.OR) {
              res = res.filter((p) => {
                return where.OR.some((cond: any) => {
                  if (cond.currentOwnerId && cond.status?.in) {
                    return p.currentOwnerId === cond.currentOwnerId && cond.status.in.includes(p.status);
                  }
                  if (cond.bookings?.some) {
                    const custId = cond.bookings.some.customerId;
                    const hasBooking = bookings.some((b) => b.plotId === p.id && b.customerId === custId && b.status === 'active');
                    return hasBooking && (!cond.status?.in || cond.status.in.includes(p.status));
                  }
                  return false;
                });
              });
            }
            return res.map((r) => ({ ...r }));
          },
          update: async ({ where, data }: any) => {
            const idx = plots.findIndex((x) => x.id === where.id);
            if (idx === -1) throw new Error('Plot not found');
            plots[idx] = { ...plots[idx], ...data };
            return { ...plots[idx] };
          },
          updateMany: async ({ where, data }: any) => {
            let count = 0;
            for (let i = 0; i < plots.length; i++) {
              if (plots[i].id === where.id && (!where.status || plots[i].status === where.status)) {
                plots[i] = { ...plots[i], ...data };
                count++;
              }
            }
            return { count };
          },
        },
        booking: {
          findUnique: async ({ where }: any) => {
            const b = bookings.find((x) => x.id === where.id);
            if (!b) return null;
            const p = plots.find((pl) => pl.id === b.plotId);
            return { ...b, plot: p ? { blockId: p.blockId } : null };
          },
          findFirst: async ({ where }: any) => {
            let res = [...bookings];
            if (where?.plotId) {
              res = res.filter((b) => b.plotId === where.plotId);
            }
            if (where?.status?.notIn) {
              res = res.filter((b) => !where.status.notIn.includes(b.status));
            }
            if (where?.OR) {
              res = res.filter((b) =>
                where.OR.some((cond: any) => {
                  if (cond.receiptFileUrl?.contains) {
                    return b.receiptFileUrl && b.receiptFileUrl.includes(cond.receiptFileUrl.contains);
                  }
                  if (cond.receiptFileUrl) {
                    return b.receiptFileUrl === cond.receiptFileUrl;
                  }
                  return false;
                }),
              );
            }
            if (res.length === 0) return null;
            const b = res[0];
            const p = plots.find((pl) => pl.id === b.plotId);
            return { ...b, plot: p ? { blockId: p.blockId } : null };
          },
          findMany: async ({ where }: any) => {
            let res = [...bookings];
            if (where.customerId) res = res.filter((b) => b.customerId === where.customerId);
            if (where.status) res = res.filter((b) => b.status === where.status);
            return res.map((r) => ({ ...r }));
          },
          create: async ({ data }: any) => {
            const row = { id: data.id || `book-${Date.now()}`, ...data };
            bookings.push(row);
            return { ...row };
          },
        },
        receiptSubmission: {
          findFirst: async () => null,
        },
        bookingRequest: {
          findUnique: async ({ where }: any) => {
            const r = bookingRequests.find((x) => x.id === where.id);
            if (!r) return null;
            const p = plots.find((pl) => pl.id === r.plotId);
            return { ...r, plot: p ? { ...p } : null };
          },
          count: async ({ where }: any = {}) => {
            let res = [...bookingRequests];
            if (where?.status) res = res.filter((x) => x.status === where.status);
            if (where?.requestedByAdminId) res = res.filter((x) => x.requestedByAdminId === where.requestedByAdminId);
            return res.length;
          },
          findMany: async ({ where, skip, take }: any = {}) => {
            let res = [...bookingRequests];
            if (where?.status) res = res.filter((x) => x.status === where.status);
            if (where?.requestedByAdminId) res = res.filter((x) => x.requestedByAdminId === where.requestedByAdminId);
            const start = skip || 0;
            const end = take ? start + take : undefined;
            return res.slice(start, end).map((r) => {
              const p = plots.find((pl) => pl.id === r.plotId);
              return {
                ...r,
                plot: p ? { id: p.id, plotNumber: p.plotNumber, size: p.size, price: p.price, blockId: p.blockId } : null,
              };
            });
          },
          findFirst: async ({ where }: any) => {
            const r = bookingRequests.find((x) => x.plotId === where.plotId && (!where.status || x.status === where.status));
            return r ? { ...r } : null;
          },
          create: async ({ data }: any) => {
            const existing = bookingRequests.find((x) => x.plotId === data.plotId && x.status === 'pending');
            if (existing) {
              const err: any = new Error('Unique constraint failed on BookingRequest(plotId, status)');
              err.code = 'P2002';
              throw err;
            }
            const row = { id: data.id || `req-${Date.now()}`, ...data };
            bookingRequests.push(row);
            return { ...row };
          },
          update: async ({ where, data }: any) => {
            const idx = bookingRequests.findIndex((x) => x.id === where.id);
            if (idx === -1) throw new Error('BookingRequest not found');
            bookingRequests[idx] = { ...bookingRequests[idx], ...data };
            return { ...bookingRequests[idx] };
          },
        },
        paymentRecord: {
          findMany: async ({ where }: any) => {
            let res = [...paymentRecords];
            if (where.bookingId) res = res.filter((pr) => pr.bookingId === where.bookingId);
            return res.map((r) => ({ ...r }));
          },
          create: async ({ data }: any) => {
            const row = { id: data.id || `pr-${Date.now()}`, ...data };
            paymentRecords.push(row);
            return { ...row };
          },
        },
        customerDocument: {
          create: async ({ data }: any) => {
            // Strictly simulate PostgreSQL trigger trg_customer_document_photo_guard
            if (data.type !== DocumentType.applicant_photo && data.type !== 'applicant_photo') {
              const err: any = new Error(
                `Policy Violation: Prime View customer documents accept only applicant_photo. Provided type: "${data.type}".`,
              );
              err.code = '23514';
              throw err;
            }
            const row = { id: data.id || `cd-${Date.now()}`, ...data };
            customerDocuments.push(row);
            return { ...row };
          },
        },
        societyDocument: {
          create: async ({ data }: any) => ({ id: `doc-${Date.now()}`, ...data }),
        },
        plotStatusHistory: {
          create: async ({ data }: any) => {
            const row = { id: `hist-${Date.now()}`, ...data, changedAt: new Date() };
            plotStatusHistory.push(row);
            return { ...row };
          },
        },
        auditEntry: {
          create: async ({ data }: any) => {
            auditEntries.push({ id: `audit-${Date.now()}`, ...data });
            return { id: `audit-${Date.now()}`, ...data };
          },
          findFirst: async () => null,
          findMany: async () => [],
        },
        reservation: {
          findFirst: async () => null,
          findMany: async () => [],
          updateMany: async () => ({ count: 0 }),
        },
        $queryRaw: async (queryParts: TemplateStringsArray, ...values: any[]) => {
          const raw = queryParts.join('?');
          if ((raw.includes('SELECT * FROM "Plot"') || raw.includes('SELECT 1 FROM "Plot"')) && raw.includes('FOR UPDATE')) {
            const plotId = values[0];
            lockedPlotIds.push(plotId);
            const p = plots.find((x) => x.id === plotId);
            return p ? [{ ...p, '1': 1 }] : [];
          }
          return [];
        },
        $executeRawUnsafe: async () => 1,
      };
      return fn(tx);
    },
  });

  const mockRealtime = {
    broadcast: () => Promise.resolve(),
  };

  const setupTestState = () => {
    customers = [];
    plots = [];
    bookings = [];
    paymentRecords = [];
    plotStatusHistory = [];
    bookingRequests = [];
    customerDocuments = [];
    auditEntries = [];
    lockedPlotIds = [];

    // Test member: Hassan
    customers.push({
      id: 'cust-hassan',
      fullName: 'Hassan Ali',
      membershipNo: 'PV-2026-101',
      accountStatus: 'active',
      city: 'Islamabad',
      phone: '03001234567',
      cnic: '3740512345671',
    });

    // Other member: Tariq
    customers.push({
      id: 'cust-tariq',
      fullName: 'Tariq Mehmood',
      membershipNo: 'PV-2026-102',
      accountStatus: 'active',
      city: 'Rawalpindi',
      phone: '03007654321',
      cnic: '3740576543211',
    });

    // Plots:
    // Hassan's 3 full payment plots (allotted)
    for (let i = 1; i <= 3; i++) {
      const pId = `plot-full-${i}`;
      plots.push({
        id: pId,
        plotNumber: `A-10${i}`,
        blockId: 'block-a',
        category: 'residential',
        size: '5 Marla',
        price: 3000000,
        status: PlotStatus.allotted,
        currentOwnerId: 'cust-hassan',
        lockReason: null,
      });
      bookings.push({
        id: `book-full-${i}`,
        customerId: 'cust-hassan',
        plotId: pId,
        paymentType: PaymentType.one_time,
        status: 'active',
      });
      paymentRecords.push({
        id: `pr-full-${i}`,
        bookingId: `book-full-${i}`,
        feeType: FeeType.plot_one_time,
        amount: 3000000,
        paidAmount: 3000000,
        status: PaymentStatus.paid,
      });
    }

    // Hassan's 1 installment plot (booked)
    const pInstId = 'plot-inst-1';
    plots.push({
      id: pInstId,
      plotNumber: 'A-104',
      blockId: 'block-a',
      category: 'residential',
      size: '10 Marla',
      price: 6500000,
      status: PlotStatus.booked,
      currentOwnerId: 'cust-hassan',
      lockReason: null,
    });
    bookings.push({
      id: 'book-inst-1',
      customerId: 'cust-hassan',
      plotId: pInstId,
      paymentType: PaymentType.installment,
      status: 'active',
      installmentPlan: { totalPayment: 6500000, numberOfInstallments: 13 },
    });
    // 13 installments: 7 paid, 6 unpaid
    for (let inst = 1; inst <= 13; inst++) {
      const isPaid = inst <= 7;
      paymentRecords.push({
        id: `pr-inst-${inst}`,
        bookingId: 'book-inst-1',
        installmentNumber: inst,
        feeType: inst === 1 ? FeeType.plot_downpayment : FeeType.plot_installment,
        amount: 500000,
        paidAmount: isPaid ? 500000 : 0,
        status: isPaid ? PaymentStatus.paid : PaymentStatus.pending,
      });
    }

    // Tariq's plot (booked)
    plots.push({
      id: 'plot-tariq-1',
      plotNumber: 'A-201',
      blockId: 'block-a',
      category: 'residential',
      size: '5 Marla',
      price: 3000000,
      status: PlotStatus.booked,
      currentOwnerId: 'cust-tariq',
      lockReason: null,
    });
    bookings.push({
      id: 'book-tariq-1',
      customerId: 'cust-tariq',
      plotId: 'plot-tariq-1',
      paymentType: PaymentType.installment,
      status: 'active',
    });

    // Unrelated Available plot
    plots.push({
      id: 'plot-avail-1',
      plotNumber: 'A-301',
      blockId: 'block-a',
      category: 'residential',
      size: '5 Marla',
      price: 3000000,
      status: PlotStatus.available,
      currentOwnerId: null,
      lockReason: null,
    });

    // Unrelated Independently Disputed plot (disputed by admin for legal/boundary issue)
    plots.push({
      id: 'plot-indep-disputed-1',
      plotNumber: 'A-401',
      blockId: 'block-a',
      category: 'residential',
      size: '5 Marla',
      price: 3000000,
      status: PlotStatus.disputed,
      preDisputeStatus: PlotStatus.available,
      disputeCustomerId: null, // No customer suspension causality!
      currentOwnerId: null,
      lockReason: null,
    });
  };

  test('Scenario 1 & 2: Suspension sets only member plots to Disputed, preserves all payments, and reactivation restores exact previous statuses', async () => {
    setupTestState();
    const mockPrisma = createMockPrisma();
    const customersService = new CustomersService(mockPrisma as any, mockRealtime as any);

    // Initial checks
    assert.equal(plots.find((p) => p.id === 'plot-inst-1').status, PlotStatus.booked);
    assert.equal(plots.find((p) => p.id === 'plot-full-1').status, PlotStatus.allotted);
    assert.equal(plots.find((p) => p.id === 'plot-avail-1').status, PlotStatus.available);
    assert.equal(plots.find((p) => p.id === 'plot-tariq-1').status, PlotStatus.booked);

    // 1. Suspend Hassan
    const suspendRes = await customersService.toggleSuspension(
      'cust-hassan',
      { action: 'suspend', reason: 'Audit review required' },
      superAdminSession
    );

    assert.equal(suspendRes.ok, true);
    assert.equal(suspendRes.customer.accountStatus, 'suspended');

    // Verify Hassan's plots: all 4 are disputed
    const hassanPlots = plots.filter((p) => ['plot-full-1', 'plot-full-2', 'plot-full-3', 'plot-inst-1'].includes(p.id));
    for (const hp of hassanPlots) {
      assert.equal(hp.status, PlotStatus.disputed, `Plot ${hp.plotNumber} must be disputed`);
      assert.equal(hp.disputeCustomerId, 'cust-hassan');
    }
    // Verify previous statuses were remembered
    assert.equal(plots.find((p) => p.id === 'plot-inst-1').preDisputeStatus, PlotStatus.booked);
    assert.equal(plots.find((p) => p.id === 'plot-full-1').preDisputeStatus, PlotStatus.allotted);

    // Verify Available plot and Tariq's plot stayed completely untouched
    assert.equal(plots.find((p) => p.id === 'plot-avail-1').status, PlotStatus.available);
    assert.equal(plots.find((p) => p.id === 'plot-tariq-1').status, PlotStatus.booked);

    // Verify complete installment preservation during suspension
    const instRecords = paymentRecords.filter((pr) => pr.bookingId === 'book-inst-1');
    assert.equal(instRecords.length, 13);
    assert.equal(instRecords.filter((pr) => pr.status === PaymentStatus.paid).length, 7);
    assert.equal(instRecords.filter((pr) => pr.status === PaymentStatus.pending).length, 6);

    // 2. Reactivate Hassan
    const reactivateRes = await customersService.toggleSuspension(
      'cust-hassan',
      { action: 'activate', reason: 'Audit cleared' },
      superAdminSession
    );

    assert.equal(reactivateRes.ok, true);
    assert.equal(reactivateRes.customer.accountStatus, 'active');

    // Verify Hassan's plots return to their EXACT previous statuses!
    assert.equal(plots.find((p) => p.id === 'plot-inst-1').status, PlotStatus.booked);
    assert.equal(plots.find((p) => p.id === 'plot-full-1').status, PlotStatus.allotted);
    assert.equal(plots.find((p) => p.id === 'plot-full-2').status, PlotStatus.allotted);
    assert.equal(plots.find((p) => p.id === 'plot-full-3').status, PlotStatus.allotted);

    // Verify dispute tracking fields are cleared
    assert.equal(plots.find((p) => p.id === 'plot-inst-1').preDisputeStatus, null);
    assert.equal(plots.find((p) => p.id === 'plot-inst-1').disputeCustomerId, null);

    // Verify installment records still 100% intact (not regenerated)
    const afterInstRecords = paymentRecords.filter((pr) => pr.bookingId === 'book-inst-1');
    assert.equal(afterInstRecords.length, 13);
    assert.equal(afterInstRecords.filter((pr) => pr.status === PaymentStatus.paid).length, 7);
    assert.equal(afterInstRecords.filter((pr) => pr.status === PaymentStatus.pending).length, 6);
  });

  test('Scenario 3: Full-payment plots are restored to Allotted with zero record loss or duplication', async () => {
    setupTestState();
    const mockPrisma = createMockPrisma();
    const customersService = new CustomersService(mockPrisma as any, mockRealtime as any);

    // Initial check: full payment plots are allotted
    const p1 = plots.find((p) => p.id === 'plot-full-1');
    assert.equal(p1.status, PlotStatus.allotted);

    // Suspend member
    await customersService.toggleSuspension('cust-hassan', { action: 'suspend' }, superAdminSession);
    assert.equal(plots.find((p) => p.id === 'plot-full-1').status, PlotStatus.disputed);
    assert.equal(plots.find((p) => p.id === 'plot-full-1').preDisputeStatus, PlotStatus.allotted);

    // Reactivate member
    await customersService.toggleSuspension('cust-hassan', { action: 'activate' }, superAdminSession);
    assert.equal(plots.find((p) => p.id === 'plot-full-1').status, PlotStatus.allotted);
    assert.equal(plots.find((p) => p.id === 'plot-full-1').preDisputeStatus, null);

    // Full payment records count remains exactly 1 per booking (no duplicate payments created)
    const pRecords = paymentRecords.filter((pr) => pr.bookingId === 'book-full-1');
    assert.equal(pRecords.length, 1);
    assert.equal(pRecords[0].status, PaymentStatus.paid);
    assert.equal(pRecords[0].paidAmount, 3000000);
  });

  test('Scenario 4 & 5: Repeated suspension cycle & Independent dispute isolation', async () => {
    setupTestState();
    const mockPrisma = createMockPrisma();
    const customersService = new CustomersService(mockPrisma as any, mockRealtime as any);

    // Suspend
    await customersService.toggleSuspension('cust-hassan', { action: 'suspend' }, superAdminSession);
    assert.equal(plots.find((p) => p.id === 'plot-inst-1').status, PlotStatus.disputed);

    // Reactivate
    await customersService.toggleSuspension('cust-hassan', { action: 'activate' }, superAdminSession);
    assert.equal(plots.find((p) => p.id === 'plot-inst-1').status, PlotStatus.booked);

    // Suspend again
    await customersService.toggleSuspension('cust-hassan', { action: 'suspend' }, superAdminSession);
    assert.equal(plots.find((p) => p.id === 'plot-inst-1').status, PlotStatus.disputed);

    // Reactivate again
    await customersService.toggleSuspension('cust-hassan', { action: 'activate' }, superAdminSession);
    assert.equal(plots.find((p) => p.id === 'plot-inst-1').status, PlotStatus.booked);

    // Verify the independently disputed plot was NEVER touched or restored!
    const indepPlot = plots.find((p) => p.id === 'plot-indep-disputed-1');
    assert.equal(indepPlot.status, PlotStatus.disputed);
    assert.equal(indepPlot.disputeCustomerId, null);
  });

  test('Scenario 6: Quick Booking supports Cash, Bank, Cheque, initial payment types, receipt upload, and optional reference', async () => {
    setupTestState();
    const mockPrisma = createMockPrisma();
    const customersService = new CustomersService(mockPrisma as any, mockRealtime as any);

    // Create Quick Booking without reference (should store null, never invent fake default)
    const res = await customersService.createMinimalBooking(
      {
        plotId: 'plot-avail-1',
        customerName: 'Zubair Khan',
        phone: '03009988776',
        city: 'Islamabad',
        paymentMethod: 'Cash',
        initialPaymentType: 'Down Payment',
        receiptStorageKey: 'receipts/zubair_deposit_123.jpg',
        plotPrice: 3000000,
      },
      superAdminSession
    );

    assert.equal(res.ok, true);
    assert.equal(res.booking.paymentMethod, 'Cash');
    assert.equal(res.booking.initialPaymentType, 'Down Payment');
    assert.equal(res.booking.receiptFileUrl, 'receipts/zubair_deposit_123.jpg');
    assert.equal(res.booking.paymentReference, null, 'Payment reference must be null when not provided');

    // Confirm receipt was persisted on booking (and not as CustomerDocument, which strictly accepts only applicant_photo per DB guard trigger)
    assert.equal(res.booking.receiptFileUrl, 'receipts/zubair_deposit_123.jpg');
    const doc = customerDocuments.find((cd) => cd.customerId === res.customer.id && cd.type !== DocumentType.applicant_photo);
    assert.equal(doc, undefined, 'Customer document table must not receive non-photo documents');
  });

  test('Scenario 7: Duplicate booking protection rejects booking or reservation attempts on pending plots', async () => {
    setupTestState();
    const mockPrisma = createMockPrisma();
    const bookingRequestsService = new BookingRequestsService(mockPrisma as any, mockRealtime as any);
    const customersService = new CustomersService(mockPrisma as any, mockRealtime as any);
    const plotsService = new PlotsService(mockPrisma as any, mockRealtime as any, {} as any);

    // Plot A-301 is available
    const targetPlot = plots.find((p) => p.id === 'plot-avail-1');
    assert.equal(targetPlot.status, PlotStatus.available);

    // 1. Sub-admin submits a BookingRequest
    const reqRes = await bookingRequestsService.createRequest(
      {
        plotId: targetPlot.id,
        customerName: 'Applicant One',
        phone: '03001122334',
        city: 'Peshawar',
        price: 3000000,
        paymentMethod: 'Bank',
        initialPaymentType: 'Down Payment',
      },
      subAdminSession
    );

    assert.equal(reqRes.ok, true);
    // Plot lockReason is now booking_request_pending
    const updatedPlot = plots.find((p) => p.id === targetPlot.id);
    assert.equal(updatedPlot.lockReason, 'booking_request_pending');

    // 2. Second sub-admin attempts to submit duplicate BookingRequest -> must be rejected!
    await assert.rejects(
      async () => {
        await bookingRequestsService.createRequest(
          {
            plotId: targetPlot.id,
            customerName: 'Applicant Two',
            phone: '03005566778',
            city: 'Lahore',
            price: 3000000,
          },
          subAdminSession
        );
      },
      (err: any) => err.response?.error === 'BOOKING_REQUEST_PENDING' || err.status === 409
    );

    // 3. Admin attempts to reserve the plot while request is pending -> must be rejected!
    await assert.rejects(
      async () => {
        await plotsService.reservePlot(
          targetPlot.id,
          {
            customerName: 'Applicant Three',
            customerPhone: '03009998887',
            tokenFee: 5000,
          },
          superAdminSession
        );
      },
      (err: any) => err.response?.error === 'BOOKING_REQUEST_PENDING' || err.status === 409
    );

    // 4. Admin attempts direct minimal booking while request is pending -> must be rejected!
    await assert.rejects(
      async () => {
        await customersService.createMinimalBooking(
          {
            plotId: targetPlot.id,
            customerName: 'Applicant Four',
            phone: '03008887776',
            city: 'Islamabad',
            plotPrice: 3000000,
          },
          superAdminSession
        );
      },
      (err: any) => err.response?.error === 'BOOKING_REQUEST_PENDING' || err.status === 409
    );
  });

  test('Scenario 8: Booking Requests API serializer includes paymentMethod, initialPaymentType, and receiptFileUrl for findAll and superAdminFindAll', async () => {
    setupTestState();
    const mockPrisma = createMockPrisma();
    const bookingRequestsService = new BookingRequestsService(mockPrisma as any, mockRealtime as any);

    // 1. Create a booking request with all payment fields and receipt
    const targetPlot = plots.find((p) => p.id === 'plot-avail-1');
    const createRes = await bookingRequestsService.createRequest(
      {
        plotId: targetPlot.id,
        customerName: 'Naveed Akhtar',
        phone: '03001239876',
        city: 'Rawalpindi',
        price: 3200000,
        priceChangeReason: 'Higher price offered',
        paymentMethod: 'Bank',
        initialPaymentType: 'Halfyear Payment',
        receiptStorageKey: 'receipts/naveed_deposit_slip.jpg',
        paymentReference: 'HBL-DEP-998877',
      },
      subAdminSession
    );

    assert.equal(createRes.ok, true);

    // 2. Query as sub-admin via getMyRequests
    const subList = await bookingRequestsService.getMyRequests(subAdminSession, { page: '1', pageSize: '10' });
    assert.equal(subList.ok, true);
    assert.ok(subList.requests.length >= 1);
    const subReq = subList.requests.find((r) => r.id === createRes.request.id);
    assert.ok(subReq, 'Request must be present in sub-admin listing');
    assert.equal(subReq.paymentMethod, 'Bank');
    assert.equal(subReq.initialPaymentType, 'Halfyear Payment');
    assert.equal(subReq.receiptFileUrl, 'receipts/naveed_deposit_slip.jpg');
    assert.equal(subReq.paymentReference, 'HBL-DEP-998877');

    // 3. Query as super-admin via getAllRequests
    const superList = await bookingRequestsService.getAllRequests(superAdminSession, { page: '1', pageSize: '10' });
    assert.equal(superList.ok, true);
    assert.ok(superList.requests.length >= 1);
    const superReq = superList.requests.find((r) => r.id === createRes.request.id);
    assert.ok(superReq, 'Request must be present in super-admin listing');
    assert.equal(superReq.paymentMethod, 'Bank');
    assert.equal(superReq.initialPaymentType, 'Halfyear Payment');
    assert.equal(superReq.receiptFileUrl, 'receipts/naveed_deposit_slip.jpg');
    assert.equal(superReq.paymentReference, 'HBL-DEP-998877');
  });

  test('Scenario 9: Quick Booking Concurrency Hardening acquires explicit Plot row-lock (SELECT ... FOR UPDATE) inside transaction', async () => {
    setupTestState();
    const mockPrisma = createMockPrisma();
    const customersService = new CustomersService(mockPrisma as any, mockRealtime as any);

    assert.equal(lockedPlotIds.length, 0);

    const bookingRes = await customersService.createMinimalBooking(
      {
        plotId: 'plot-avail-1',
        customerName: 'Adnan Siddiqui',
        phone: '03005544332',
        city: 'Islamabad',
        paymentMethod: 'Cheque',
        initialPaymentType: 'Down Payment',
        plotPrice: 3000000,
      },
      superAdminSession
    );

    assert.equal(bookingRes.ok, true);
    // Explicit PostgreSQL row lock MUST have been acquired on plot-avail-1
    assert.ok(lockedPlotIds.includes('plot-avail-1'), 'createMinimalBooking must acquire pessimistic Plot row lock');
  });

  test('Scenario 10: Quick Booking with receipt vs without receipt & StorageService access authorization', async () => {
    setupTestState();
    const mockPrisma = createMockPrisma();
    const customersService = new CustomersService(mockPrisma as any, mockRealtime as any);
    const storageService = new StorageService(mockPrisma as any);

    // 1. Quick Booking WITH receipt image
    const withReceiptRes = await customersService.createMinimalBooking(
      {
        plotId: 'plot-avail-1',
        customerName: 'Tariq Mehmood',
        phone: '03001234567',
        city: 'Rawalpindi',
        paymentMethod: 'Bank',
        initialPaymentType: 'Down Payment',
        receiptStorageKey: 'receipts/tariq_slip.png',
        plotPrice: 3000000,
      },
      superAdminSession
    );

    assert.equal(withReceiptRes.ok, true);
    assert.equal(withReceiptRes.booking.receiptFileUrl, 'receipts/tariq_slip.png');
    // Ensure no CustomerDocument was created (strictly adhering to applicant_photo constraint)
    assert.equal(customerDocuments.length, 0);

    // Test StorageService.assertDocumentAccess (via generateSignedViewUrl)
    // a. Super Admin access -> allowed
    const saView = await storageService.generateSignedViewUrl(
      { bucket: 'receipts', key: 'receipts/tariq_slip.png' },
      superAdminSession
    );
    assert.equal(saView.ok, true);
    assert.ok(saView.viewUrl.includes('receipts/tariq_slip.png'));

    // b. Assigned Sub Admin (block-a) -> allowed
    const subView = await storageService.generateSignedViewUrl(
      { bucket: 'receipts', key: 'receipts/tariq_slip.png' },
      subAdminSession
    );
    assert.equal(subView.ok, true);

    // c. Unassigned Sub Admin (outside block) -> forbidden
    const unassignedSubSession = {
      ...subAdminSession,
      assignedBlocks: ['other-block-xyz'],
    };
    await assert.rejects(
      async () => {
        await storageService.generateSignedViewUrl(
          { bucket: 'receipts', key: 'receipts/tariq_slip.png' },
          unassignedSubSession
        );
      },
      (err: any) => err.status === 403
    );

    // d. Matching customer -> allowed
    const matchingCustSession = {
      role: 'customer',
      customerId: withReceiptRes.customer.id,
    };
    const custView = await storageService.generateSignedViewUrl(
      { bucket: 'receipts', key: 'receipts/tariq_slip.png' },
      matchingCustSession
    );
    assert.equal(custView.ok, true);

    // e. Non-matching customer -> forbidden
    const otherCustSession = {
      role: 'customer',
      customerId: 'other-cust-id-999',
    };
    await assert.rejects(
      async () => {
        await storageService.generateSignedViewUrl(
          { bucket: 'receipts', key: 'receipts/tariq_slip.png' },
          otherCustSession
        );
      },
      (err: any) => err.status === 403
    );

    // 2. Quick Booking WITHOUT receipt image
    plots.push({
      id: 'plot-avail-2',
      plotNumber: '302',
      blockId: 'block-a',
      status: PlotStatus.available,
      price: 3000000,
      size: '5 Marla',
      category: 'residential',
      currentOwnerId: null,
      lockedBy: null,
      lockedByName: null,
      lockedAt: null,
      lockReason: null,
      version: 0,
    });

    const withoutReceiptRes = await customersService.createMinimalBooking(
      {
        plotId: 'plot-avail-2',
        customerName: 'Kashif Ali',
        phone: '03007654321',
        city: 'Lahore',
        paymentMethod: 'Cash',
        initialPaymentType: 'Down Payment',
        plotPrice: 3000000,
      },
      superAdminSession
    );

    assert.equal(withoutReceiptRes.ok, true);
    assert.equal(withoutReceiptRes.booking.receiptFileUrl, null);
    assert.equal(customerDocuments.length, 0);
  });

  test('Scenario 11: Booking Request Approval with receipt vs without receipt & StorageService access', async () => {
    setupTestState();
    const mockPrisma = createMockPrisma();
    const bookingRequestsService = new BookingRequestsService(mockPrisma as any, mockRealtime as any);
    const storageService = new StorageService(mockPrisma as any);

    // 1. Sub-admin creates Booking Request WITH receipt image
    const reqWithReceipt = await bookingRequestsService.createRequest(
      {
        plotId: 'plot-avail-1',
        customerName: 'Imran Abbas',
        phone: '03331122334',
        city: 'Karachi',
        price: 3000000,
        paymentMethod: 'Bank',
        initialPaymentType: 'Down Payment',
        receiptStorageKey: 'receipts/imran_transfer_proof.pdf',
        paymentReference: 'PAY-REF-99881',
      },
      subAdminSession
    );
    assert.equal(reqWithReceipt.ok, true);
    assert.equal(reqWithReceipt.request.receiptFileUrl, 'receipts/imran_transfer_proof.pdf');

    // Super Admin approves request WITH receipt
    const approveWithRes = await bookingRequestsService.approveRequest(reqWithReceipt.request.id, superAdminSession);
    assert.equal(approveWithRes.ok, true);
    const approvedBooking1 = bookings.find((b) => b.id === approveWithRes.bookingId);
    assert.ok(approvedBooking1, 'Approved booking must be created');
    assert.equal(approvedBooking1.receiptFileUrl, 'receipts/imran_transfer_proof.pdf');
    // Ensure no CustomerDocument was created
    assert.equal(customerDocuments.length, 0);

    // Verify StorageService authorizes viewing the approved booking's receipt
    const saView = await storageService.generateSignedViewUrl(
      { bucket: 'receipts', key: 'receipts/imran_transfer_proof.pdf' },
      superAdminSession
    );
    assert.equal(saView.ok, true);
    assert.ok(saView.viewUrl.includes('receipts/imran_transfer_proof.pdf'));

    // 2. Sub-admin creates Booking Request WITHOUT receipt image
    plots.push({
      id: 'plot-avail-3',
      plotNumber: '303',
      blockId: 'block-a',
      status: PlotStatus.available,
      price: 3000000,
      size: '5 Marla',
      category: 'residential',
      currentOwnerId: null,
      lockedBy: null,
      lockedByName: null,
      lockedAt: null,
      lockReason: null,
      version: 0,
    });

    const reqWithoutReceipt = await bookingRequestsService.createRequest(
      {
        plotId: 'plot-avail-3',
        customerName: 'Bilal Farooq',
        phone: '03335566778',
        city: 'Faisalabad',
        price: 3000000,
        paymentMethod: 'Cash',
        initialPaymentType: 'Down Payment',
      },
      subAdminSession
    );
    assert.equal(reqWithoutReceipt.ok, true);
    assert.equal(reqWithoutReceipt.request.receiptFileUrl, null);

    // Super Admin approves request WITHOUT receipt
    const approveWithoutRes = await bookingRequestsService.approveRequest(reqWithoutReceipt.request.id, superAdminSession);
    assert.equal(approveWithoutRes.ok, true);
    const approvedBooking2 = bookings.find((b) => b.id === approveWithoutRes.bookingId);
    assert.ok(approvedBooking2, 'Approved booking must be created');
    assert.equal(approvedBooking2.receiptFileUrl, null);
    assert.equal(customerDocuments.length, 0);
  });
});
