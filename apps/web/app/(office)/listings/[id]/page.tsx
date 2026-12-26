import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { isId } from '@/lib/ids';
import { ListingPage } from './listing-page';

export const metadata: Metadata = { title: 'Listing' };

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!isId(id)) notFound();
  return <ListingPage key={id} id={id} />;
}
