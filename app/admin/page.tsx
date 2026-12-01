/**
 * Server wrapper for /admin (B7).
 *
 * The admin dashboard UI is a client component (page-client.tsx)
 * and cannot call the server-side guard itself, so this server
 * wrapper calls requireAdminPage() first — getUser() + role +
 * permissions re-check, fail-closed — before the client
 * component renders. The /admin layout guard still runs first;
 * this is defense in depth, exactly like the server admin pages.
 */

import { requireAdminPage } from '@/lib/admin-page-guard';
import AdminPage from './page-client';

export const dynamic = 'force-dynamic';

export default async function AdminPageServer() {
  await requireAdminPage();
  return <AdminPage />;
}
