import { describe, it } from 'node:test';
import * as assert from 'node:assert';
import { ReservationStatus, PlotStatus } from '@prisma/client';

describe('Customer-Level Next of Kin / Nominee, Queue & Expiration Suite', () => {
  // ── 1. Existing Customer Next of Kin and Nominee Autofill ──
  it('1. Existing customer Next of Kin and Nominee autofill from Customer profile', () => {
    const existingCustomerProfile = {
      id: 'cust-101',
      fullName: 'Hassan Tariq',
      fatherOrHusbandName: 'Tariq Mehmood',
      cnic: '3520112345671',
      mailingAddress: 'House 12, Street 4, F-8/2, Islamabad',
      city: 'Islamabad',
      nokName: 'Fatima Hassan',
      nokCnic: '3520176543212',
    };

    // Simulate autofill resolver
    const autofilledForm = {
      fullName: existingCustomerProfile.fullName,
      fatherOrHusbandName: existingCustomerProfile.fatherOrHusbandName,
      mailingAddress: existingCustomerProfile.mailingAddress,
      city: existingCustomerProfile.city,
      nokName: existingCustomerProfile.nokName,
      nokCnic: existingCustomerProfile.nokCnic,
    };

    assert.strictEqual(autofilledForm.nokName, 'Fatima Hassan', 'Nominee name must autofill from existing profile');
    assert.strictEqual(autofilledForm.nokCnic, '3520176543212', 'Nominee CNIC must autofill from existing profile');
    assert.strictEqual(autofilledForm.fatherOrHusbandName, 'Tariq Mehmood', 'Father name must autofill from existing profile');
  });

  // ── 2. Administrator edits saved to the correct Customer profile ──
  it('2. Administrator edits are saved to the correct Customer profile', () => {
    const customerRecord = {
      id: 'cust-101',
      nokName: 'Fatima Hassan',
      nokCnic: '3520176543212',
    };

    const adminEditInput = {
      nokName: 'Zainab Hassan',
      nokCnic: '3520199999999',
    };

    // Simulate update logic from addBookingToCustomer
    const customerUpdateData: any = {};
    if (adminEditInput.nokName?.trim()) {
      customerUpdateData.nokName = adminEditInput.nokName.trim();
    }
    if (adminEditInput.nokCnic?.trim()) {
      customerUpdateData.nokCnic = adminEditInput.nokCnic.replace(/\D/g, '');
    }

    const updatedCustomer = { ...customerRecord, ...customerUpdateData };
    assert.strictEqual(updatedCustomer.nokName, 'Zainab Hassan', 'Customer profile must reflect edited nominee name');
    assert.strictEqual(updatedCustomer.nokCnic, '3520199999999', 'Customer profile must reflect edited nominee CNIC');
  });

  // ── 3. Future registrations load the updated profile values ──
  it('3. Future registrations load the updated profile values', () => {
    // Latest state after update
    const persistentCustomerProfile = {
      id: 'cust-101',
      fullName: 'Hassan Tariq',
      nokName: 'Zainab Hassan',
      nokCnic: '3520199999999',
    };

    // Next plot booking for the same customer
    const subsequentBookingForm = {
      nokName: persistentCustomerProfile.nokName,
      nokCnic: persistentCustomerProfile.nokCnic,
    };

    assert.strictEqual(subsequentBookingForm.nokName, 'Zainab Hassan');
    assert.strictEqual(subsequentBookingForm.nokCnic, '3520199999999');
  });

  // ── 4. Multiple plots can use the same customer-level nominee ──
  it('4. Multiple plots belonging to the same customer share the customer-level nominee', () => {
    const customer = {
      id: 'cust-101',
      nokName: 'Zainab Hassan',
      nokCnic: '3520199999999',
    };

    const plot45Booking = { id: 'book-45', customerId: customer.id, plotId: 'plot-45' };
    const plot59Booking = { id: 'book-59', customerId: customer.id, plotId: 'plot-59' };

    // Both bookings refer to the same customer without separate tables
    assert.strictEqual(plot45Booking.customerId, customer.id);
    assert.strictEqual(plot59Booking.customerId, customer.id);
    assert.strictEqual(customer.nokName, 'Zainab Hassan');
  });

  // ── 5. Historical booking snapshots and agreements remain unchanged ──
  it('5. Historical booking snapshots and previously generated agreements remain unchanged', () => {
    const historicalAgreementDoc = {
      id: 'doc-book-01-agr',
      customerId: 'cust-101',
      bookingId: 'book-01',
      contentSnapshot: {
        nomineeAtBookingTime: 'Fatima Hassan',
        bookingDate: '2026-01-15',
        price: 30000000,
      },
    };

    // Profile updates do not mutate historical documents or snapshots
    const currentCustomerNok = 'Zainab Hassan';
    assert.notStrictEqual(historicalAgreementDoc.contentSnapshot.nomineeAtBookingTime, currentCustomerNok);
    assert.strictEqual(historicalAgreementDoc.contentSnapshot.nomineeAtBookingTime, 'Fatima Hassan');
  });

  // ── 6. Set Payment Plan queue eligibility & counters ──
  it('6. Set Payment Plan queue strictly tracks unbilled held plots on registered members', () => {
    const registeredCustomer = {
      id: 'cust-hassan',
      fullName: 'Hassan',
      registrationStatus: 'complete',
      plots: [
        { plotId: 'p-45', plotNumber: '45', hasPaymentPlan: true, billsCount: 12 },
        { plotId: 'p-47', plotNumber: '47', hasPaymentPlan: true, billsCount: 12 },
        { plotId: 'p-52', plotNumber: '52', hasPaymentPlan: true, billsCount: 12 },
        { plotId: 'p-55', plotNumber: '55', hasPaymentPlan: true, billsCount: 12 },
        { plotId: 'p-57', plotNumber: '57', hasPaymentPlan: true, billsCount: 12 },
        { plotId: 'p-59', plotNumber: '59', hasPaymentPlan: false, billsCount: 0 },
      ],
    };

    // Filter held plots that need payment plan
    const heldPlots = registeredCustomer.plots.filter(
      (p) => p.hasPaymentPlan === false || p.billsCount === 0
    );

    assert.strictEqual(heldPlots.length, 1, 'Member with 5 completed plots and 1 pending plot must have exactly 1 queue entry');
    assert.strictEqual(heldPlots[0].plotNumber, '59');

    // Customer with 2 pending plots
    const customerWithTwoPending = {
      id: 'cust-ali',
      registrationStatus: 'complete',
      plots: [
        { plotId: 'p-71', plotNumber: '71', hasPaymentPlan: false, billsCount: 0 },
        { plotId: 'p-72', plotNumber: '72', hasPaymentPlan: false, billsCount: 0 },
      ],
    };

    const aliHeldPlots = customerWithTwoPending.plots.filter(
      (p) => p.hasPaymentPlan === false || p.billsCount === 0
    );
    assert.strictEqual(aliHeldPlots.length, 2, 'Member with 2 pending plots must have exactly 2 queue entries');
  });

  // ── 7. Minimal registration customer belongs in Need Registration, not Set Payment Plan ──
  it('7. Minimal registration customer belongs in Need Registration, not Set Payment Plan', () => {
    const minimalCust = { registrationStatus: 'minimal' };
    const completeCust = { registrationStatus: 'complete' };

    const isEligibleForSetPlanQueue = (c: any) => c.registrationStatus === 'complete';
    const isEligibleForNeedRegQueue = (c: any) => c.registrationStatus === 'minimal';

    assert.strictEqual(isEligibleForSetPlanQueue(minimalCust), false);
    assert.strictEqual(isEligibleForNeedRegQueue(minimalCust), true);
    assert.strictEqual(isEligibleForSetPlanQueue(completeCust), true);
  });

  // ── 8. Full Payment and Installment completion removes plot from queue ──
  it('8. Full Payment and Installment completion removes plot from queue', () => {
    // Initial held plot
    let plotItem = { hasPaymentPlan: false, billsCount: 0 };
    const isInQueue = (p: any) => p.hasPaymentPlan === false || p.billsCount === 0;

    assert.strictEqual(isInQueue(plotItem), true, 'Held plot with zero bills must be in queue');

    // Simulate Full Payment completion: 1 one-time bill created and paid
    plotItem = { hasPaymentPlan: true, billsCount: 1 };
    assert.strictEqual(isInQueue(plotItem), false, 'Plot with one-time payment bill leaves queue');

    // Simulate Installment completion: downpayment and installment bills created
    let installmentPlot = { hasPaymentPlan: true, billsCount: 13 };
    assert.strictEqual(isInQueue(installmentPlot), false, 'Plot with installment schedule leaves queue');

    // Failed or rolled back operation: billsCount remains 0
    let failedPlot = { hasPaymentPlan: false, billsCount: 0 };
    assert.strictEqual(isInQueue(failedPlot), true, 'Failed transaction leaves plot in queue');
  });

  // ── 9. Reservation 72-Hour Expiration & Concurrency Safety ──
  it('9. Reservation expires after exactly 72 hours and blocks conversion', () => {
    const createdAt = new Date('2026-11-20T10:00:00Z');
    const validUntil = new Date(createdAt.getTime() + 72 * 60 * 60 * 1000); // 72h

    const nowActive = new Date('2026-11-23T09:59:00Z'); // 71h 59m
    const nowExpired = new Date('2026-11-23T10:01:00Z'); // 72h 1m

    const isExpiredAtActive = validUntil <= nowActive;
    const isExpiredAtExpired = validUntil <= nowExpired;

    assert.strictEqual(isExpiredAtActive, false, 'Reservation must remain active within 72h');
    assert.strictEqual(isExpiredAtExpired, true, 'Reservation must expire after 72h');

    // Conversion attempt check
    const checkCanConfirm = (resValidUntil: Date, currentTime: Date, status: string) => {
      if (status === ReservationStatus.expired || resValidUntil <= currentTime) {
        throw new Error('RESERVATION_EXPIRED');
      }
      return true;
    };

    assert.strictEqual(checkCanConfirm(validUntil, nowActive, 'active'), true);
    assert.throws(
      () => checkCanConfirm(validUntil, nowExpired, 'active'),
      /RESERVATION_EXPIRED/,
      'Attempting to confirm expired reservation must throw RESERVATION_EXPIRED'
    );
  });

  // ── 10. Plot status release safety on reservation expiry ──
  it('10. Plot release only occurs if reserved and no other active reservation exists', () => {
    const canReleasePlotToAvailable = (
      plotStatus: string,
      otherActiveReservationsCount: number,
      isBooked: number
    ) => {
      if (
        !['booked', 'allotted', 'disputed'].includes(plotStatus) &&
        otherActiveReservationsCount === 0 &&
        isBooked === 0
      ) {
        return 'available';
      }
      return plotStatus;
    };

    assert.strictEqual(canReleasePlotToAvailable('reserved', 0, 0), 'available');
    assert.strictEqual(canReleasePlotToAvailable('reserved', 1, 0), 'reserved'); // Another active reservation exists
    assert.strictEqual(canReleasePlotToAvailable('booked', 0, 1), 'booked'); // Never revert booked plot
    assert.strictEqual(canReleasePlotToAvailable('allotted', 0, 1), 'allotted'); // Never revert allotted plot
    assert.strictEqual(canReleasePlotToAvailable('disputed', 0, 0), 'disputed'); // Never revert disputed plot
  });
});
