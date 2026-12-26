import type { Metadata } from 'next';
import { FailedImports } from './failed-imports';

export const metadata: Metadata = { title: 'Failed imports' };

export default function FailedImportsPage() {
  return <FailedImports />;
}
