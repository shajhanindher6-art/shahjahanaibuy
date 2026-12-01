/**
 * Server wrapper for /admin/intake/ebay (B7).
 *
 * The eBay intake UI is a client component (page-client.tsx) and
 * cannot call the server-side guard itself, so this server
 * wrapper calls requireAdminPage() first — getUser() + role +
 * permissions re-check, fail-closed — before the client
 * component renders. The /admin layout guard still runs first;
 * this is defense in depth, exactly like the server admin pages.
 */

import { requireAdminPage } from '@/lib/admin-page-guard';
import EbayIntakePage from './page-client';

export const dynamic = 'force-dynamic';

export default async function EbayIntakePageServer() {
  await requireAdminPage();
  return <EbayIntakePage />;
}
