import {
  reportOrderState,
  reportPlacedOrder,
  type SdkVolumeOrderStateReport,
  type SdkVolumePlacedOrder,
} from '../volume-observations.js';
import type { SdkVolumeReporter } from '../volume-reporter.js';

/**
 * 2026-12-02: Shared volume-reporting seam for venue account clients. Reporting is internal
 * tracking only (zero credits, never billable), so it is always on when a reporter and a
 * Predictefy-issued account alias are present. Every call is synchronous and never throws, so a
 * failed or rate-limited reporter cannot change a trade result.
 */
export interface VenueVolumeOptions {
  volumeReporter?: SdkVolumeReporter;
  volumeAccountAlias?: string;
}

export class VenueVolumeSink {
  constructor(
    private readonly venueId: string,
    private readonly options: VenueVolumeOptions = {},
  ) {}

  placed(order: Omit<SdkVolumePlacedOrder, 'venueId' | 'accountAlias'>): void {
    try {
      reportPlacedOrder(this.options.volumeReporter, {
        ...order,
        venueId: this.venueId,
        accountAlias: this.options.volumeAccountAlias ?? '',
      });
    } catch {
      /* Reporting never changes a trade. */
    }
  }

  state(report: Omit<SdkVolumeOrderStateReport, 'venueId' | 'accountAlias'>): void {
    try {
      reportOrderState(this.options.volumeReporter, {
        ...report,
        venueId: this.venueId,
        accountAlias: this.options.volumeAccountAlias ?? '',
      });
    } catch {
      /* Reporting never changes a trade. */
    }
  }
}
