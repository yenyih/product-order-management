import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { readOrderPage } from '@/lib/server/order-page';
import { EsimCard } from './esim-card';

// For the buyer, whoever has the link from the email, mostly on a phone. The token in the address
// opens the eSIMs: the page makes no request to anyone, and nothing here may log the address.

export const metadata: Metadata = {
  title: { absolute: 'Your eSIMs' },
  referrer: 'no-referrer',
  // Phones would turn parts of the codes into links.
  formatDetection: { telephone: false, address: false, email: false },
};

export default async function BuyerPage({ params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const page = await readOrderPage(token);
  if (!page) notFound();
  const number = page.items.reduce((sum, { units }) => sum + units.length, 0);
  const isAnyReady = page.items.some(({ units }) => units.some(({ status }) => status === 'ready'));
  return (
    <main className="mx-auto max-w-lg px-4 py-6 text-base">
      <h1 className="text-2xl font-semibold">{number === 1 ? 'Your eSIM' : 'Your eSIMs'}</h1>
      <p className="mt-1 text-muted">
        Keep this link to yourself: whoever has it can install your{' '}
        {number === 1 ? 'eSIM' : 'eSIMs'}.
        {isAnyReady && (
          <>
            {' '}
            <a href="#install">How to install</a>
          </>
        )}
      </p>
      {page.items.map(({ title, units }, item) => (
        <section key={item} className="mt-6">
          <h2 className="text-lg font-semibold">{title}</h2>
          {units.map((esim, index) => (
            <EsimCard
              key={index}
              esim={esim}
              name={units.length === 1 ? 'eSIM' : `eSIM ${index + 1} of ${units.length}`}
            />
          ))}
        </section>
      ))}
      {isAnyReady && <HowToInstall />}
    </main>
  );
}

function HowToInstall() {
  return (
    <section id="install" className="mt-6 rounded-lg border border-line bg-white p-4">
      <h2 className="font-semibold">How to install</h2>
      <ol className="mt-2 list-decimal space-y-1.5 pl-5">
        <li>Do it shortly before you travel, with a good Wi-Fi connection.</li>
        <li>
          Add the eSIM to your phone, in one of two ways:
          <ul className="mt-1 list-disc space-y-1 pl-5">
            <li>
              <strong>With a second screen:</strong> open this page there, and scan the QR code with
              your phone’s camera.
            </li>
            <li>
              <strong>With this phone only:</strong> in its settings for mobile data, choose to add
              an eSIM and to enter the details by hand. The codes are under the QR code.
            </li>
          </ul>
        </li>
        <li>When you arrive, turn the eSIM and its data roaming on.</li>
      </ol>
      <p className="mt-3 text-muted">
        Each QR code works on one phone only. Don’t delete the eSIM before your trip is over: it
        can’t be installed again.
      </p>
    </section>
  );
}
