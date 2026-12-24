import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { isId } from '@/lib/ids';
import { OrderPage } from './order-page';

export const metadata: Metadata = { title: 'Order' };

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!isId(id)) notFound();
  return <OrderPage id={id} />;
}
