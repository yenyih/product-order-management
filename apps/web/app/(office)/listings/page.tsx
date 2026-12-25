import type { Metadata } from 'next';
import { ListingList } from './listing-list';

export const metadata: Metadata = { title: 'Listings' };

export default function ListingsPage() {
  return <ListingList />;
}
