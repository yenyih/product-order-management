import { renderSVG } from 'uqr';

/** What GET /v1/order-page/:token answers. */
export interface OrderPage {
  items: { title: string; units: BuyerEsim[] }[];
}

export interface BuyerEsim {
  status: 'preparing' | 'ready' | 'on_hold' | 'cancelled' | 'refunded';
  /** Only with `ready`. */
  qrCode: string | null;
}

/** The two parts that an iPhone asks for by hand. Null if the code isn't of the usual form. */
export function manualCode(qrCode: string): { address: string; activationCode: string } | null {
  const [, address, activationCode] = /^LPA:1\$([^$]+)\$([^$]+)/.exec(qrCode) ?? [];
  return address && activationCode ? { address, activationCode } : null;
}

/**
 * The QR code as an address that holds the image itself, so that no request is made for it. An
 * `<img>`, unlike drawn shapes, can be pressed and held to install the eSIM on the phone it is on.
 */
export function qrImage(text: string): string {
  // Scanners need the white border of 4.
  const svg = renderSVG(text, { ecc: 'M', border: 4 });
  return `data:image/svg+xml;base64,${btoa(svg)}`;
}
