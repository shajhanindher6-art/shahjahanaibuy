/**
 * Server wrapper for /admin/fact-check (B7).
 *
 * The fact-check UI is a client component (page-client.tsx) and
 * cannot call the server-side guard itself, so this server
 * wrapper calls requireAdminPage() first — getUser() + role +
 * permissions re-check, fail-closed — before the client
 * component renders. The /admin layout guard still runs first;
 * this is defense in depth, exactly like the server admin pages.
 * The client-side role check inside the component stays as a
 * further layer.
 */

import { requireAdminPage } from '@/lib/admin-page-guard';
import FactCheckAdminPage from './page-client';

export const dynamic = 'force-dynamic';

export default async function FactCheckAdminPageServer() {
  await requireAdminPage();
  return <FactCheckAdminPage />;
}
