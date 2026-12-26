import type { Permission } from '@/lib/endpoints/auth';

/** The pages in the side bar, for whoever has the permission. Add a new screen here. */
export const NAVIGATION: { href: string; text: string; permission: Permission }[] = [
  { href: '/', text: 'Dashboard', permission: 'orders.view' },
  { href: '/orders', text: 'Orders', permission: 'orders.view' },
  { href: '/refunds', text: 'Refunds', permission: 'orders.view' },
  { href: '/failed-imports', text: 'Failed imports', permission: 'orders.view' },
  { href: '/listings', text: 'Listings', permission: 'listings.view' },
  { href: '/prices', text: 'Prices', permission: 'listings.view' },
  { href: '/catalogue', text: 'Catalogue', permission: 'listings.view' },
  { href: '/reports', text: 'Reports', permission: 'profit.view' },
  { href: '/settings', text: 'Settings', permission: 'settings.edit' },
  { href: '/users', text: 'Users', permission: 'users.edit' },
  { href: '/audit', text: 'Audit log', permission: 'audit.view' },
];
