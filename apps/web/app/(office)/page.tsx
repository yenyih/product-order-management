import { redirect } from 'next/navigation';

/** The dashboard comes here. Until then the orders are the start page. */
export default function StartPage() {
  redirect('/orders');
}
