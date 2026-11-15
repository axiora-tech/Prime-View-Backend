import { Injectable, ForbiddenException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

@Injectable()
export class MeService {
  constructor(private prisma: PrismaService) {}

  async getPlots(customerId: string) {
    return this.prisma.withScopedSession({ role: 'customer', customerId }, async (tx) => {
      const plots = await tx.plot.findMany({
        where: {
          OR: [
            { currentOwnerId: customerId },
            { bookings: { some: { customerId } } },
          ],
        },
        include: {
          reservations: {
            where: { customerId },
          },
          statusHistory: {
            where: { toStatus: 'allotted' },
            orderBy: { changedAt: 'desc' },
            take: 1,
            select: { changedAt: true },
          },
          bookings: {
            where: { customerId },
            include: {
              payments: {
                select: {
                  id: true,
                  feeType: true,
                  amount: true,
                  paidAmount: true,
                  status: true,
                },
              },
            },
          },
        },
      });

      return plots.map((p: any) => {
        const allPayments = (p.bookings || []).flatMap((booking: any) => booking.payments || []);
        const billsCount = allPayments.filter((pay: any) =>
          ['plot_installment', 'plot_one_time', 'plot_downpayment', 'plot_biannual', 'plot_possession'].includes(pay.feeType),
        ).length;
        const hasPaymentPlan = billsCount > 0;
        const allotmentDate = p.status === 'allotted' && p.statusHistory?.[0]?.changedAt
          ? p.statusHistory[0].changedAt
          : null;

        return {
          ...p,
          hasPaymentPlan,
          billsCount,
          allotmentDate,
          bookings: (p.bookings || []).map((booking: any) => ({
            ...booking,
            hasPaymentPlan,
            billsCount,
          })),
        };
      });
    });
  }

  async getPayments(customerId: string, plotId?: string) {
    return this.prisma.withScopedSession({ role: 'customer', customerId }, async (tx) => {
      const records = await tx.paymentRecord.findMany({
        where: {
          booking: {
            customerId,
            ...(plotId && plotId !== 'all' ? { plotId } : {}),
          },
        },
        select: {
          id: true,
          bookingId: true,
          feeType: true,
          installmentNumber: true,
          dueDate: true,
          paidDate: true,
          transactionRef: true,
          amount: true,
          paidAmount: true,
          status: true,
          booking: {
            select: {
              plotId: true,
              plot: {
                select: {
                  plotNumber: true,
                },
              },
            },
          },
        },
        orderBy: {
          dueDate: 'desc',
        },
      });

      return records.map((record: any) => ({
        id: record.id,
        bookingId: record.bookingId,
        feeType: record.feeType,
        installmentNumber: record.installmentNumber,
        dueDate: record.dueDate,
        paidDate: record.paidDate,
        transactionRef: record.transactionRef,
        amount: record.amount,
        paidAmount: record.paidAmount,
        status: record.status,
        plotId: record.booking?.plotId ?? null,
        plotNumber: record.booking?.plot?.plotNumber ?? null,
        booking: record.booking,
      }));
    });
  }

  async getDocuments(customerId: string) {
    return this.prisma.withScopedSession({ role: 'customer', customerId }, async (tx) => {
      return tx.societyDocument.findMany({
        where: { customerId },
        orderBy: { uploadedAt: 'desc' },
      });
    });
  }
}
