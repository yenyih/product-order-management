import type { Metadata } from 'next';
import { PriceList } from './price-list';

export const metadata: Metadata = { title: 'Prices' };

export default function PricesPage() {
  return <PriceList />;
}
