import { CopyButton } from '@/components/copy-button';
import { type BuyerEsim, manualCode, qrImage } from '@/lib/order-page';

/** Without a QR code: what that means for the buyer. */
const WITHOUT_CODE: Record<BuyerEsim['status'], [title: string, text: string]> = {
  // Only if the API sends no code with it.
  ready: ['Being prepared', 'Open this page again in a few minutes.'],
  preparing: [
    'Being prepared',
    'This usually takes a few minutes. Open this page again soon: the QR code will be here.',
  ],
  on_hold: [
    'On hold',
    'A cancellation or refund is being looked at, so there is no QR code for now. Contact the shop if you did not ask for it.',
  ],
  cancelled: ['Cancelled', 'This eSIM was cancelled. There is nothing to install.'],
  refunded: ['Refunded', 'This eSIM was refunded and must not be used any more.'],
};

export function EsimCard({ esim, name }: { esim: BuyerEsim; name: string }) {
  const { status, qrCode } = esim;
  if (status !== 'ready' || !qrCode) {
    const [title, text] = WITHOUT_CODE[status];
    return (
      <article className="mt-3 rounded-lg border border-line bg-white p-4">
        <h3 className="text-muted">{name}</h3>
        <p className="mt-1 text-lg font-semibold">{title}</p>
        <p className="mt-1 text-muted">{text}</p>
      </article>
    );
  }
  const manual = manualCode(qrCode);
  return (
    <article className="mt-3 rounded-lg border border-line bg-white p-4">
      <h3 className="text-muted">{name}</h3>
      {/* Not next/image, which would ask our server for it by its address. */}
      <img
        src={qrImage(qrCode)}
        alt={`QR code of ${name}`}
        width={280}
        height={280}
        className="mx-auto my-3 w-full max-w-72"
      />
      <details className="border-t border-line pt-3">
        <summary className="cursor-pointer py-1 font-medium text-accent">
          Install on this phone, by hand
        </summary>
        <div className="mt-2 space-y-4">
          {manual && (
            <>
              <Code label="SM-DP+ address (iPhone)" value={manual.address} />
              <Code label="Activation code (iPhone)" value={manual.activationCode} />
            </>
          )}
          <Code label={manual ? 'Whole code (Android)' : 'Code'} value={qrCode} />
        </div>
      </details>
    </article>
  );
}

function Code({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <p className="font-medium">{label}</p>
      <p className="my-1 rounded-md bg-slate-100 p-2 font-mono text-sm wrap-anywhere select-all">
        {value}
      </p>
      <CopyButton text={value} />
    </div>
  );
}
