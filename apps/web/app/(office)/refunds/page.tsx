import type { Metadata } from 'next';
import { RefundList } from './refund-list';

export const metadata: Metadata = { title: 'Refunds' };

export default function RefundsPage() {
  return <RefundList />;
}
