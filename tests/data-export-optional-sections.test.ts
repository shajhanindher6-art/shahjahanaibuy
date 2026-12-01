/**
 * Type-sync follow-up (Brief 1, N-L-01): UserDataExport['sections']
 * lists subscriptions/billingHistory as optional keys, and the shared
 * helpers tolerate missing sections instead of crashing on undefined.
 */
import { describe, expect, it } from 'vitest';
import {
  buildExportDocument,
  buildExportSection,
  emptyExportSection,
  exportNonEmptySections,
  exportTotalRows,
  type UserDataExport,
} from '@/lib/data-export';

function tenSectionDoc(): UserDataExport {
  return buildExportDocument('user-1', {
    profile: buildExportSection([{ id: 1 }]),
    wishlists: emptyExportSection(),
    wishlistItems: buildExportSection([{ id: 1 }, { id: 2 }]),
    alerts: emptyExportSection(),
    buyList: emptyExportSection(),
    savings: emptyExportSection(),
    searchHistory: emptyExportSection(),
    referralLinks: emptyExportSection(),
    productViews: emptyExportSection(),
    userPreferences: emptyExportSection(),
  });
}

describe('optional billing sections (N-L-01 type sync)', () => {
  it('helpers work on a 10-section document (billing keys absent)', () => {
    const doc = tenSectionDoc();
    expect(exportTotalRows(doc)).toBe(3);
    expect(exportNonEmptySections(doc)).toEqual(['profile', 'wishlistItems']);
  });

  it('helpers count the billing sections when present', () => {
    const doc = tenSectionDoc();
    doc.sections.subscriptions = buildExportSection([{ plan: 'premium' }]);
    doc.sections.billingHistory = buildExportSection([
      { amount_paid: 999 },
      { amount_paid: 499 },
    ]);
    expect(exportTotalRows(doc)).toBe(6);
    expect(exportNonEmptySections(doc)).toEqual([
      'profile',
      'wishlistItems',
      'subscriptions',
      'billingHistory',
    ]);
  });

  it('helpers tolerate explicitly undefined billing sections', () => {
    const doc = tenSectionDoc();
    doc.sections.subscriptions = undefined;
    doc.sections.billingHistory = undefined;
    expect(exportTotalRows(doc)).toBe(3);
    expect(exportNonEmptySections(doc)).toEqual(['profile', 'wishlistItems']);
  });

  it('buildExportDocument accepts a 12-section object typed as sections', () => {
    const sections: UserDataExport['sections'] = {
      ...tenSectionDoc().sections,
      subscriptions: buildExportSection([{ plan: 'premium', status: 'active' }]),
      billingHistory: buildExportSection([{ amount_paid: 999, status: 'paid' }]),
    };
    const doc = buildExportDocument('user-1', sections);
    expect(exportTotalRows(doc)).toBe(5);
    expect(doc.sections.subscriptions?.rows[0]).toEqual({
      plan: 'premium',
      status: 'active',
    });
  });
});
