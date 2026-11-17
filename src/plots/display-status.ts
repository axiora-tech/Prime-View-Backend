export interface DisplayStatusResult {
  displayStatus: 'available' | 'reserved' | 'booked' | 'allotted' | 'disputed';
  displayStatusReason?: string | null;
  isCustomerSuspended?: boolean;
  customerSuspensionReason?: string | null;
}

/**
 * P2-03 Single Resolver:
 * resolveDisplayStatus(plot, ownerAccountStatus) ->
 *   - If plot.status === 'disputed' -> 'disputed' (genuine legal dispute)
 *   - A customer suspension preserves underlying lifecycle status (booked, allotted, etc.)
 *     and marks isCustomerSuspended = true with customerSuspensionReason.
 *   - Otherwise -> plot.status
 */
export function resolveDisplayStatus(
  plot: { status: string; disputeReason?: string | null },
  ownerAccountStatus?: string | null
): DisplayStatusResult {
  const isCustomerSuspended = Boolean(ownerAccountStatus === 'suspended');
  const customerSuspensionReason = isCustomerSuspended
    ? 'Customer account suspended'
    : null;

  if (plot.status === 'disputed') {
    return {
      displayStatus: 'disputed',
      displayStatusReason: plot.disputeReason || 'Plot is under genuine dispute',
      isCustomerSuspended,
      customerSuspensionReason,
    };
  }

  return {
    displayStatus: plot.status as any,
    displayStatusReason: null,
    isCustomerSuspended,
    customerSuspensionReason,
  };
}

export function attachDisplayStatus<
  T extends { status: string; disputeReason?: string | null; currentOwner?: { accountStatus?: string | null } | null }
>(plot: T): T & DisplayStatusResult {
  const statusResult = resolveDisplayStatus(
    plot,
    plot.currentOwner?.accountStatus
  );
  return {
    ...plot,
    ...statusResult,
  };
}
